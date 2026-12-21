mod support;
use serde_json::{json, Value};
use support::Server;

fn reference(value: &Value) -> Value {
    json!({"id":value["id"],"updatedAt":value["updatedAt"]})
}

#[tokio::test]
async fn managed_world_records_are_private_durable_and_pruned_atomically() {
    let dir = tempfile::tempdir().unwrap();
    let key = "private-test-operator";
    let options = [
        ("BOX_RUNNER_OPERATOR_TOKEN", key),
        ("BOX_TRAINING_DATA_DIR", dir.path().to_str().unwrap()),
    ];
    let first = Server::start("world", &options).await;
    let (a, token) = first.session().await;
    let (b, _) = first.session().await;
    let (c, _) = first.session().await;
    let runs = "/runtime/v1/runs";
    first.get(runs, &token, 401).await;
    first.get(&format!("{runs}?kind=none"), key, 400).await;
    first
        .get(&format!("{runs}?kind=all&kind=world"), key, 400)
        .await;
    let page = first
        .get(&format!("{runs}?kind=world&limit=1"), key, 200)
        .await;
    assert_eq!(page["total"], 3);
    let second = first
        .get(
            &format!("{runs}?limit=1&before={}", page["next"].as_str().unwrap()),
            key,
            200,
        )
        .await;
    assert_ne!(page["runs"][0]["id"], second["runs"][0]["id"]);
    assert_eq!(page["runs"][0]["inUse"], true);
    let prune = format!("{runs}/prune");
    first
        .post(
            &prune,
            key,
            json!({"records":[reference(&page["runs"][0])]}),
            409,
        )
        .await;
    let record = |url: &str| format!("{runs}/{}", url.trim_start_matches("/sessions/"));
    let command = json!({"requestId":"operator-request-01"});
    first
        .post(
            &format!("{}/commands/pause", record(&b)),
            key,
            command.clone(),
            409,
        )
        .await;
    first
        .post(
            &format!("{}/commands/cancel", record(&b)),
            key,
            command,
            200,
        )
        .await;
    first.get(&b, "", 404).await;
    first.delete(&a, &token, 200).await;
    drop(first); // Abrupt restart while C is active.
    let server = Server::start("world", &options).await;
    let x = server.get(&record(&a), key, 200).await;
    let y = server.get(&record(&b), key, 200).await;
    let z = server.get(&record(&c), key, 200).await;
    assert_eq!(x["status"], "suspended");
    assert_eq!(y["status"], "cancelled");
    assert_eq!(z["reason"], "supervisor_restart");
    server
        .post(
            &prune,
            key,
            json!({"records":[reference(&x),{"id":y["id"],"updatedAt":"stale"}]}),
            412,
        )
        .await;
    server.get(&record(&a), key, 200).await;
    server
        .post(
            &prune,
            key,
            json!({"records":[reference(&x),reference(&y)]}),
            200,
        )
        .await;
    assert_eq!(server.get(runs, key, 200).await["total"], 1);
}
