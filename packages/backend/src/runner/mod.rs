//! Built-in Runner. All access goes through the same leased Control endpoints
//! as an external runner. No world administrator token is needed in this task.
mod experiment;
mod planner;

use crate::common::*;
use axum::{extract::State, routing::get, Router};
use reqwest::Client;
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    task::JoinSet,
    time::{sleep, timeout, Instant},
};

#[derive(Clone)]
struct Broker {
    client: Client,
    base: String,
}
impl Broker {
    async fn call(&self, path: &str, secret: &str, post: bool, body: Option<&Value>) -> Api<Value> {
        let url = format!("{}{path}", self.base);
        let mut req = if post {
            self.client.post(url)
        } else {
            self.client.get(url)
        };
        if let Some(body) = body {
            req = req.json(body)
        }
        if path.ends_with("/claim") {
            req = req.header("prefer", "wait=5");
        }
        let response = req
            .bearer_auth(secret)
            .timeout(Duration::from_secs(12))
            .send()
            .await
            .map_err(|_| err(503, "runner_control_unavailable"))?;
        let status = response.status();
        let value = response
            .json::<Value>()
            .await
            .map_err(|_| err(502, "runner_invalid_response"))?;
        if !status.is_success() {
            let code = value["error"]
                .as_str()
                .or_else(|| value["code"].as_str())
                .filter(|s| token_id(s, 64))
                .unwrap_or("runner_world_error");
            return Err(err(status.as_u16(), code));
        }
        Ok(value)
    }
}
struct Lease {
    broker: Broker,
    run_id: String,
    secret: String,
    config: Value,
    duration: Duration,
}
fn rejected(error: &ApiError) -> bool {
    matches!(error.0, 401 | 403 | 404) || error.code() == "runner_lease_inactive"
}
impl Lease {
    fn new(broker: Broker, job: &Value) -> Api<Self> {
        if !uuid(s(&job["runId"]))
            || s(&job["leaseToken"]).is_empty()
            || !(1..=3600).contains(&u(&job["leaseSeconds"]))
            || !job["config"].is_object()
        {
            return Err(bad("runner_invalid_job"));
        }
        Ok(Self {
            broker,
            run_id: s(&job["runId"]).into(),
            secret: s(&job["leaseToken"]).into(),
            config: job["config"].clone(),
            duration: Duration::from_secs(u(&job["leaseSeconds"])),
        })
    }
    async fn post(&self, path: &str, data: Option<&Value>) -> Api<Value> {
        self.broker
            .call(
                &format!("/runs/{}/{path}", self.run_id),
                &self.secret,
                true,
                data,
            )
            .await
    }
    async fn open_session(&self) -> Api<Value> {
        // Control makes session creation idempotent for this lease. Retry
        // explicit admission refusals only. The enclosing experiment deadline
        // and heartbeat still cancel this wait on timeout or lease loss.
        let mut pause = Duration::from_millis(250);
        loop {
            match self.post("session", None).await {
                Err(e)
                    if e.0 == 429
                        && matches!(
                            e.code(),
                            "session_limit"
                                | "server_busy"
                                | "session_busy"
                                | "creation_registry_full"
                        ) =>
                {
                    sleep(pause).await;
                    pause = (pause * 2).min(Duration::from_secs(1));
                }
                result => return result,
            }
        }
    }
    async fn renew(&self) {
        let mut expires = Instant::now() + self.duration;
        let mut next = (self.duration / 3).min(Duration::from_secs(2));
        loop {
            sleep(next).await;
            let remaining = expires.saturating_duration_since(Instant::now());
            let Ok(result) = timeout(remaining, self.post("heartbeat", None)).await else {
                return;
            };
            match result {
                Ok(_) => {
                    expires = Instant::now() + self.duration;
                    next = (self.duration / 3).min(Duration::from_secs(2));
                }
                Err(e) if rejected(&e) => return,
                Err(_) => next = Duration::from_millis(500),
            }
        }
    }
    async fn run(&self) {
        let deadline = Duration::from_secs(u(&self.config["timeoutSeconds"]).clamp(2, 300));
        let result = tokio::select! {
            biased;
            _=self.renew()=>return,
            result=timeout(deadline,self.experiment())=>result
        };
        let outcome = match result {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(e)) if rejected(&e) => return,
            Ok(Err(e)) => {
                tracing::warn!(run=%self.run_id,error=e.code(),"runner stopped");
                json!({"status":"failed","reason":e.code()})
            }
            Err(_) => json!({"status":"timeout","reason":"wall_timeout"}),
        };
        let _ = timeout(self.duration, async {
            while let Err(e) = self.post("finish", Some(&outcome)).await {
                if rejected(&e) {
                    break;
                }
                sleep(Duration::from_millis(500)).await;
            }
        })
        .await;
    }
}
#[derive(Default)]
struct Health {
    registered: bool,
    runs: BTreeSet<String>,
}
type Shared = Arc<Mutex<Health>>;
struct Active(Shared, String);
impl Drop for Active {
    fn drop(&mut self) {
        self.0.lock().unwrap().runs.remove(&self.1);
    }
}
struct Worker {
    broker: Broker,
    route: String,
    token: String,
    file: Option<PathBuf>,
    capacity: usize,
    state: Shared,
}
impl Worker {
    async fn register(&mut self) -> Api<()> {
        if let Some(path) = &self.file {
            self.token = tokio::fs::read_to_string(path)
                .await
                .map_err(|_| err(503, "runner_token_unavailable"))?
                .trim()
                .to_owned();
        }
        let data = json!({"protocolVersion":1,"capabilities":{
            "scenes":threebox_control_server::http::RUNNER_SCENES,
            "equipmentCommandScenes":["industrial-park-v2","industrial-park-contention-v1"],
            "physics":["kinematic","rapier"],"faults":["none","transport","recoverable","resident"],
            "strategies":["planner"],"sceneReleaseFormats":["3dbox-scene-release-v1"],
            "worldFeatures":["explicit-agent-spawns","task-flow-v1"],"maxCoordinators":4,"concurrency":self.capacity
        }});
        self.broker
            .call(
                &format!("{}/register", self.route),
                &self.token,
                true,
                Some(&data),
            )
            .await?;
        self.state.lock().unwrap().registered = true;
        Ok(())
    }
    async fn work(&mut self, jobs: &mut JoinSet<()>) -> Api<()> {
        self.register().await?;
        loop {
            while let Some(result) = jobs.try_join_next() {
                if let Err(e) = result {
                    tracing::error!(%e,"runner job ended unexpectedly")
                }
            }
            if jobs.len() >= self.capacity {
                let _ = jobs.join_next().await;
                continue;
            }
            let earliest_retry = Instant::now() + Duration::from_millis(500);
            let response = self
                .broker
                .call(&format!("{}/claim", self.route), &self.token, true, None)
                .await?;
            let job = &response["job"];
            if job.is_null() {
                // Older Control versions ignore Prefer and reply immediately.
                tokio::time::sleep_until(earliest_retry).await;
                continue;
            }
            let lease = Lease::new(self.broker.clone(), job)?;
            let active = Active(self.state.clone(), lease.run_id.clone());
            self.state.lock().unwrap().runs.insert(lease.run_id.clone());
            jobs.spawn(async move {
                let _active = active;
                lease.run().await
            });
        }
    }
    async fn run(mut self) {
        let mut jobs = JoinSet::new();
        loop {
            if let Err(e) = self.work(&mut jobs).await {
                self.state.lock().unwrap().registered = false;
                tracing::warn!(code = e.code(), "runner waiting for Control");
                sleep(Duration::from_secs(2)).await;
            }
        }
    }
}
async fn health(State(state): State<Shared>) -> Api {
    let state = state.lock().unwrap();
    Ok(response(
        if state.registered { 200 } else { 503 },
        &json!({"ok":state.registered,"registered":state.registered,"protocolVersion":1,
        "runId":state.runs.first(),"runIds":state.runs,"active":state.runs.len()}),
    ))
}
pub async fn start() -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind(address("BOX_RUNNER", 8790)?).await?;
    println!("Runner listening on {}", listener.local_addr()?);
    run(listener).await
}
pub async fn run(listener: tokio::net::TcpListener) -> anyhow::Result<()> {
    let id = env_or("BOX_RUNNER_ID", "builtin");
    anyhow::ensure!(token_id(&id, 64), "invalid BOX_RUNNER_ID");
    let token = env_or("BOX_RUNNER_TOKEN", "");
    let file = if token.is_empty() {
        std::env::var_os("BOX_RUNNER_TOKEN_FILE")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    } else {
        None
    };
    anyhow::ensure!(
        file.is_some() || !token.is_empty(),
        "set BOX_RUNNER_TOKEN or BOX_RUNNER_TOKEN_FILE"
    );
    let capacity =
        setting("BOX_RUNNER_CONCURRENCY", 4, 1, 4)?.min(setting("BOX_WORLD_WORKERS", 16, 1, 256)?);
    let base = format!(
        "{}/runners/v1",
        origin("BOX_CONTROL_URL", "http://127.0.0.1:8789")?
    );
    let worker = Worker {
        broker: Broker {
            client: client()?,
            base,
        },
        state: Shared::default(),
        route: format!("/runners/{id}"),
        token,
        file,
        capacity,
    };
    let app = Router::new()
        .route("/health", get(health))
        .with_state(worker.state.clone());
    let listener = serve("runner", listener, app);
    tokio::select! {r=listener=>r,_=worker.run()=>anyhow::bail!("Runner stopped")}
}
