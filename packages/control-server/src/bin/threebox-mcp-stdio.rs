#[tokio::main]
async fn main() -> anyhow::Result<()> {
    threebox_control_server::stdio::serve().await
}
