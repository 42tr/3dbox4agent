mod artifact;
pub mod evaluation_plan;
pub mod http;
pub mod run_store;
mod runner;
#[path = "../../world/scenes/catalog.rs"]
pub mod scene_catalog;
pub mod task_mcp;
pub mod task_runs;

pub mod stdio;

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut encoded = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(&mut encoded, "{byte:02x}").unwrap();
    }
    encoded
}
