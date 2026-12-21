//! One process and one Tokio runtime, retaining the established HTTP
//! interfaces between services. Only Console is exposed off loopback.
use crate::{common::*, console, runner, scene, world};
use anyhow::{Context, Result};
use std::{
    env, fs,
    io::Write,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener},
    path::Path,
    time::Duration,
};
use tokio::{
    net::TcpListener as AsyncListener,
    task::JoinSet,
    time::{sleep, timeout},
};

fn operator_token(root: &Path) -> Result<String> {
    if let Some(token) = env::var("BOX_RUNNER_OPERATOR_TOKEN")
        .ok()
        .filter(|t| !t.is_empty())
    {
        return Ok(token);
    }
    let file = root.join("operator.token");
    match create_file(&file) {
        Ok(mut out) => {
            out.write_all(hex(&random::<32>()).as_bytes())?;
            out.sync_all()?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e.into()),
    }
    let meta = fs::symlink_metadata(&file)?;
    anyhow::ensure!(
        meta.is_file() && meta.len() <= 8192,
        "invalid operator token file"
    );
    let token = fs::read_to_string(&file)?.trim().to_string();
    anyhow::ensure!(token.len() >= 32, "invalid saved operator token");
    Ok(token)
}
const SERVICES: [(&str, &str, u16); 5] = [
    ("world", "WORLD_PORT", 8786),
    ("scene", "SCENE_PORT", 8791),
    ("control", "CONTROL_PORT", 8789),
    ("runner", "BOX_RUNNER_PORT", 8790),
    ("console", "CONSOLE_PORT", 8787),
];
pub struct Standalone {
    listeners: [TcpListener; 5],
    checks: Vec<String>,
}
// A wildcard listener can be probed on loopback. A listener bound to a
// specific interface must be probed on that address, including for IPv6.
fn local_endpoint(addr: SocketAddr) -> SocketAddr {
    if !addr.ip().is_unspecified() {
        addr
    } else if addr.is_ipv6() {
        (Ipv6Addr::LOCALHOST, addr.port()).into()
    } else {
        (Ipv4Addr::LOCALHOST, addr.port()).into()
    }
}
fn url(name: &str, addr: SocketAddr) -> String {
    let path = if name == "control" {
        "/world/health"
    } else {
        "/health"
    };
    format!("http://{}{path}", local_endpoint(addr))
}
impl Standalone {
    /// Called on the single main thread, before starting a runtime or logger.
    /// Reserve every port before any recovery code can touch a data store.
    pub fn configure() -> Result<Self> {
        let mut ports = Vec::new();
        let mut listeners = vec![];
        let mut checks = vec![];
        for (name, key, port) in SERVICES {
            let port = setting(key, port as usize, 0, 65535)? as u16;
            let bind = if name == "console" {
                env_or("CONSOLE_BIND", "127.0.0.1").parse::<IpAddr>()?
            } else {
                Ipv4Addr::LOCALHOST.into()
            };
            let listener = TcpListener::bind((bind, port))
                .with_context(|| format!("bind {name} at {bind}:{port}"))?;
            listener.set_nonblocking(true)?;
            let port = listener.local_addr()?.port();
            env::set_var(key, port.to_string());
            ports.push(port);
            listeners.push(listener);
            checks.push(url(name, (bind, port).into()));
        }
        let root = data_path("BOX_DATA_DIR", ".3dbox");
        for child in ["", "world", "control", "console", "scene", "runner-auth"] {
            private_dir(&root.join(child))?
        }
        let operator = operator_token(&root)?;
        for (k, child) in [
            ("BOX_CONTROL_DATA_DIR", "control"),
            ("BOX_RUNNER_DATA_DIR", "control"),
            ("BOX_SCENE_DATA_DIR", "scene"),
            ("BOX_CONSOLE_DATA_DIR", "console"),
            ("BOX_TRAINING_DATA_DIR", "world/training"),
            ("BOX_EVENT_JOURNAL_DIR", "world/event-journals"),
            ("BOX_CATALOG_PATH", "world/experiment-catalog.sqlite3"),
            ("BOX_RUNNER_BOOTSTRAP_FILE", "runner-auth/builtin.token"),
            ("BOX_RUNNER_TOKEN_FILE", "runner-auth/builtin.token"),
        ] {
            env::set_var(k, root.join(child))
        }
        env::set_var("BOX_RUNNER_OPERATOR_TOKEN", operator);
        env::set_var("BOX_WORLD_API_ONLY", "1");
        env::set_var("BOX_RUNNER_ID", "builtin");
        env::set_var("BOX_RUNNER_TOKEN", "");
        if env::var_os("BOX_REPLAY_JOURNAL").is_none() {
            env::set_var("BOX_REPLAY_JOURNAL", "1")
        }
        for (key, index) in [
            ("WORLD_URL", 0),
            ("BOX_WORLD_URL", 0),
            ("BOX_SCENE_URL", 1),
            ("BOX_CONTROL_URL", 2),
        ] {
            env::set_var(key, format!("http://127.0.0.1:{}", ports[index]));
        }
        env::set_var("CONTROL_BIND", format!("127.0.0.1:{}", ports[2]));
        if env::var_os("BOX_CONSOLE_URL").is_none() {
            let console = local_endpoint(listeners[4].local_addr()?);
            env::set_var("BOX_CONSOLE_URL", format!("http://{console}"))
        }
        Ok(Self {
            listeners: listeners.try_into().expect("five service listeners"),
            checks,
        })
    }
    pub async fn start(self) -> Result<()> {
        let [world, scene, control, runner, console] = self.listeners;
        let mut tasks = JoinSet::new();
        let engine = world::World::new()?;
        let sessions = world::router(engine.clone());
        tasks.spawn(world::run(AsyncListener::from_std(world)?, engine));
        tasks.spawn(scene::run(AsyncListener::from_std(scene)?));
        // Control initializes durable state, including the Runner credential.
        // Launch the broker and its worker together only after that succeeds.
        tasks.spawn(async move {
            let app = threebox_control_server::http::router().await?;
            tokio::try_join!(
                serve("control", AsyncListener::from_std(control)?, app),
                runner::run(AsyncListener::from_std(runner)?)
            )?;
            Ok(())
        });
        tasks.spawn(console::run(
            AsyncListener::from_std(console)?,
            Some(sessions),
        ));
        let ready = async {
            let http = client()?;
            timeout(Duration::from_secs(60), async {
                while !healthy(&http, &self.checks).await {
                    sleep(Duration::from_millis(100)).await
                }
            })
            .await
            .context("standalone startup timed out")?;
            tracing::info!("All services are ready");
            Ok::<(), anyhow::Error>(())
        };
        tokio::select! {
            r=ready=>{r?;tokio::select!{
                _=shutdown()=>(),
                ended=tasks.join_next()=>{if let Some(status)=ended{status??}}
            }}
            _=shutdown()=>(),
            ended=tasks.join_next()=>{if let Some(status)=ended{status??}}
        }
        // All component servers listen for the same OS shutdown signal.
        // Bound graceful draining in case a remote client keeps a stream open.
        let drain = async {
            while let Some(status) = tasks.join_next().await {
                status??
            }
            Ok::<(), anyhow::Error>(())
        };
        match timeout(Duration::from_secs(7), drain).await {
            Ok(status) => status,
            Err(_) => {
                tasks.shutdown().await;
                Ok(())
            }
        }
    }
}
async fn healthy(http: &reqwest::Client, urls: &[String]) -> bool {
    let checks = urls.iter().map(|url| async move {
        let Ok(res) = http.get(url).timeout(Duration::from_secs(2)).send().await else {
            return false;
        };
        res.status().is_success()
            && res
                .json::<serde_json::Value>()
                .await
                .is_ok_and(|v| v["ok"] == true)
    });
    futures_util::future::join_all(checks)
        .await
        .into_iter()
        .all(|ok| ok)
}
pub async fn healthcheck(target: Option<&str>) -> Result<()> {
    let mut checks = vec![];
    for (name, key, default) in SERVICES {
        if target.is_some_and(|s| s != name) {
            continue;
        }
        let default = match (target, name) {
            (Some("world"), _) => 8787,
            (Some("console"), _) => 8780,
            _ => default,
        };
        let addr = if target == Some("control") {
            env_or("CONTROL_BIND", "127.0.0.1:8789").parse::<SocketAddr>()?
        } else if target.is_some() || name == "console" {
            address(key.trim_end_matches("_PORT"), default)?
        } else {
            let port = setting(key, default as usize, 1, 65535)? as u16;
            (Ipv4Addr::LOCALHOST, port).into()
        };
        checks.push(url(name, addr))
    }
    anyhow::ensure!(
        !checks.is_empty() && healthy(&client()?, &checks).await,
        "service unavailable"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn probes_match_the_actual_listener() {
        for (bind, want) in [
            ("0.0.0.0:8789", "127.0.0.1:8789"),
            ("127.0.0.2:8789", "127.0.0.2:8789"),
            ("[::]:8789", "[::1]:8789"),
            ("[::1]:8789", "[::1]:8789"),
        ] {
            assert_eq!(
                url("control", bind.parse().unwrap()),
                format!("http://{want}/world/health")
            );
        }
    }
}
