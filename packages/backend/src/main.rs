#![recursion_limit = "384"]
mod common;
mod console;
mod grpc;
#[cfg(test)]
mod primitive_tests;
mod runner;
mod scene;
mod scenes;
mod standalone;
mod unicode;
mod world;
use std::{env, io::IsTerminal, path::Path, time::Duration};
use threebox_control_server::{http, stdio};

fn main() -> anyhow::Result<()> {
    let mut args = env::args();
    let program = args.next().unwrap_or_default();
    let name = Path::new(&program).file_stem().and_then(|v| v.to_str());
    let command = match name {
        Some("threebox-control-server") => "control".into(),
        Some("threebox-mcp-stdio") => "mcp-stdio".into(),
        _ => args.next().unwrap_or_else(|| "standalone".into()),
    };
    match command.as_str() {
        "hash-password" => return console::password(),
        "deployment-status" => {
            let file = args.next().ok_or_else(|| anyhow::anyhow!("Expected path to control.sqlite3"))?;
            let status = threebox_control_server::run_store::deployment_status(Path::new(&file))?;
            println!("{status}");
            return Ok(());
        }
        "--version" | "-V" => {
            println!("threebox-backend {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        "--help" | "-h" => {
            println!("Usage: threebox-backend [standalone | world | control | scene | runner | console | grpc | mcp-stdio | healthcheck [service] | deployment-status <control.sqlite3> | hash-password]");
            return Ok(());
        }
        _ => (),
    }
    let host = (command == "standalone")
        .then(standalone::Standalone::configure)
        .transpose()?;
    let check = matches!(command.as_str(), "healthcheck" | "--healthcheck");
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_ansi(std::io::stderr().is_terminal() && env::var_os("NO_COLOR").is_none())
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    let mut builder = if check {
        tokio::runtime::Builder::new_current_thread()
    } else {
        let mut b = tokio::runtime::Builder::new_multi_thread();
        let cpus = std::thread::available_parallelism().map_or(2, usize::from);
        b.worker_threads(common::setting("BOX_IO_THREADS", cpus.clamp(2, 8), 1, 64)?);
        b
    };
    let runtime = builder.enable_all().build()?;
    let result = runtime.block_on(async {
        match command.as_str() {
            "standalone" => host.unwrap().start().await,
            "world" => world::start().await,
            "grpc" => grpc::start().await,
            "scene" => scene::start().await,
            "runner" => runner::start().await,
            "console" => console::start().await,
            "control" => http::serve().await,
            "mcp-stdio" => stdio::serve().await,
            "healthcheck" | "--healthcheck" => {
                standalone::healthcheck(args.next().as_deref()).await
            }
            _ => anyhow::bail!("unknown service, see --help"),
        }
    });
    runtime.shutdown_timeout(Duration::from_secs(2));
    result
}
