mod support;

use reqwest::Method;
use serde_json::{json, Value};
use support::Server;
use uuid::Uuid;
fn key() -> Value {
    Uuid::new_v4().to_string().into()
}
fn field<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap()
}

#[tokio::test]
async fn training_shares_limits_recovers_once_and_rejects_old_owners() {
    let dir = tempfile::tempdir().unwrap();
    let operator = "training-test-operator";
    let options = [
        ("BOX_RUNNER_OPERATOR_TOKEN", operator),
        ("BOX_TRAINING_DATA_DIR", dir.path().to_str().unwrap()),
        ("BOX_WORLD_WORKERS", "2"),
    ];
    let server = Server::start("world", &options).await;
    let endpoint = "/training/v1/sessions";
    let data =
        json!({"creationKey":key(),"presetId":"hall-basic-v1","clock":"manual","record":true});
    server.post(endpoint, "", data.clone(), 401).await;
    let (a, b) = tokio::join!(
        server
            .client
            .post(format!("{}{endpoint}", server.url))
            .bearer_auth(operator)
            .json(&data)
            .send(),
        server
            .client
            .post(format!("{}{endpoint}", server.url))
            .bearer_auth(operator)
            .json(&data)
            .send()
    );
    let mut codes = [
        a.as_ref().unwrap().status().as_u16(),
        b.as_ref().unwrap().status().as_u16(),
    ];
    codes.sort();
    assert_eq!(codes, [200, 201]);
    let session = a.unwrap().json::<Value>().await.unwrap();
    assert_eq!(session, b.unwrap().json::<Value>().await.unwrap());
    let token = field(&session, "token");
    let id = field(&session, "sessionId");
    let path = format!("{endpoint}/{id}");
    let commands = format!("{path}/commands");
    let steps = format!("{path}/steps");
    let (world, admin) = server.session().await;
    server
        .post(
            endpoint,
            operator,
            json!({"creationKey":key(),"presetId":"hall-basic-v1"}),
            429,
        )
        .await;
    server
        .post(
            &commands,
            token,
            json!({"episode":1,"requestId":key(),"type":"baseline","enabled":true}),
            200,
        )
        .await;
    server
        .post(
            &commands,
            token,
            json!({"episode":1,"requestId":key(),"type":"start"}),
            200,
        )
        .await;
    let step = json!({"episode":1,"requestId":key(),"count":111});
    let (progress, retry) = tokio::join!(
        server.post(&steps, token, step.clone(), 200),
        server.post(&steps, token, step.clone(), 200)
    );
    assert_eq!(progress["state"], retry["state"]);
    assert_eq!(progress["state"]["tick"], 111);
    assert_eq!(
        server
            .post(&format!("{world}/step"), &admin, json!({"count":2}), 200)
            .await["world"]["tick"],
        2
    );
    let attempt = field(&progress["history"], "id");
    let resume = format!("/training/v1/attempts/{attempt}/resume");
    let request = json!({"requestId":key()});
    let (r1, r2) = tokio::join!(
        server.post(&resume, operator, request.clone(), 200),
        server.post(&resume, operator, request.clone(), 200)
    );
    assert_eq!(r1, r2);
    assert_ne!(r1["token"], token);
    server.get(&path, token, 401).await;
    let new = field(&r1, "token");
    server
        .post(
            &steps,
            new,
            json!({"episode":1,"count":5,"requestId":key()}),
            409,
        )
        .await;
    assert_eq!(r1["state"]["episode"], 2);
    server
        .post(
            &commands,
            new,
            json!({"episode":2,"type":"resume","requestId":key()}),
            200,
        )
        .await;
    let run = format!("/runtime/v1/runs/{id}/commands");
    let req = json!({"requestId":key()});
    let pause = server
        .post(&format!("{run}/pause"), operator, req.clone(), 200)
        .await;
    assert_eq!(pause["status"], "paused");
    assert_eq!(
        pause,
        server
            .post(&format!("{run}/pause"), operator, req.clone(), 200)
            .await
    );
    server
        .post(&format!("{run}/cancel"), operator, req, 409)
        .await;
    let active = format!("/training/v1/attempts/{attempt}");
    server
        .request(
            Method::DELETE,
            &active,
            operator,
            json!({"expectedRevision":1}),
            409,
        )
        .await;
    drop(server);
    let server = Server::start("world", &options).await;
    let r = server
        .post(&resume, operator, json!({"requestId":key()}), 200)
        .await;
    assert_eq!(r["state"]["tick"], 111);
    assert_eq!(r["state"]["episode"], 3);
    assert_eq!(r["state"]["status"], "paused");
    let close = format!(
        "/runtime/v1/runs/{}/commands/cancel",
        field(&r, "sessionId")
    );
    let cmd = json!({"requestId":key()});
    for _ in 0..2 {
        assert_eq!(
            server.post(&close, operator, cmd.clone(), 200).await["status"],
            "cancelled"
        )
    }
    let archived = server.get(&active, operator, 200).await;
    assert_eq!(archived["outcome"], "cancelled");
    let records = json!({"records":[{"id":attempt,"revision":archived["revision"]}]});
    let bundle = server
        .post(
            "/training/v1/attempts/batch-export",
            operator,
            records.clone(),
            200,
        )
        .await;
    assert_eq!(bundle["reports"][0]["history"]["id"], attempt);
    server
        .post("/training/v1/attempts/batch-delete", operator, records, 200)
        .await;
    server.get(&active, operator, 404).await;
}

#[tokio::test]
async fn long_poll_uses_no_worker_while_waiting() {
    let server = Server::start("world", &[("BOX_WORLD_PARALLELISM", "1")]).await;
    let session = server
        .post(
            "/training/v1/sessions",
            "",
            json!({"creationKey":key(),"presetId":"hall-basic-v1"}),
            201,
        )
        .await;
    let path = format!("/training/v1/sessions/{}", field(&session, "sessionId"));
    let token = field(&session, "token");
    server
        .post(
            &format!("{path}/commands"),
            token,
            json!({"requestId":key(),"episode":1,"type":"start"}),
            200,
        )
        .await;
    let mut state = server.get(&path, token, 200).await;
    for _ in 0..90 {
        if state["state"]["status"] == "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        state = server.get(&path, token, 200).await;
    }
    assert_eq!(state["state"]["status"], "running");
    let tick = state["state"]["tick"].as_u64().unwrap();
    let updates = futures_util::future::join_all((0..32).map(|_| async {
        server
            .get(&format!("{path}?afterTick={tick}"), token, 200)
            .await
    }))
    .await;
    assert!(updates
        .iter()
        .all(|v| v["tickPolling"] == true && v["state"]["tick"].as_u64().unwrap() > tick));
}
