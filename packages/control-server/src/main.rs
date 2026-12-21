use std::env;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(env::var("RUST_LOG").unwrap_or_else(|_| "threebox_control_server=info".into()))
        .with_ansi(
            std::io::IsTerminal::is_terminal(&std::io::stdout())
                && env::var_os("NO_COLOR").is_none(),
        )
        .init();

    threebox_control_server::http::serve().await
}
