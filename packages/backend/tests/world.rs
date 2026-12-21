mod support;
use futures_util::{future::join_all, SinkExt, StreamExt};
use serde_json::{json, Value};
use std::time::Duration;
use support::Server;
use tokio_tungstenite::{connect_async, tungstenite::Message};

#[tokio::test]
async fn a_full_session_queue_leaves_capacity_for_another_world() {
    let srv = Server::start(
        "world",
        &[
            ("BOX_WORLD_WORKERS", "2"),
            ("BOX_WORLD_PARALLELISM", "1"),
            ("BOX_IO_THREADS", "1"),
        ],
    )
    .await;
    let health = srv.get("/health", "", 200).await;
    let scheduler = &health["scheduler"];
    assert_eq!(scheduler["sessionRequestLimit"], 64);
    assert!(scheduler["requestLimit"].as_u64().unwrap() >= 128);

    let (hot, token) = srv
        .create(json!({"sceneId":"industrial-park-v2","seed":42}))
        .await;
    let (other, key) = srv.session().await;
    let step = format!("{hot}/step");
    let advance = srv.post(&step, &token, json!({"count":80}), 200);
    let flood = async {
        tokio::time::sleep(Duration::from_millis(10)).await;
        let mut pending: futures_util::stream::FuturesUnordered<_> = (0..90)
            .map(|_| {
                srv.client
                    .get(format!("{}{hot}", srv.url))
                    .bearer_auth(&token)
                    .send()
            })
            .collect();
        let mut replies = 0;
        while let Some(result) = pending.next().await {
            let response = result.unwrap();
            let status = response.status().as_u16();
            let value: Value = response.json().await.unwrap();
            // Fast disks can finish the whole step before every read arrives.
            // Any backpressure here must be specific to this session.
            match status {
                200 => assert!(value["world"]["tick"].is_number()),
                429 => assert_eq!(value["error"], "session_busy"),
                _ => panic!("unexpected response: {status}"),
            }
            if replies == 0 {
                let cold = srv
                    .post(&format!("{other}/step"), &key, json!({}), 200)
                    .await;
                assert_eq!(cold["world"]["tick"], 1);
            }
            replies += 1;
        }
        assert_eq!(replies, 90);
    };
    let (advanced, ()) = tokio::join!(advance, flood);
    assert_eq!(advanced["executed"], 80);
    assert_eq!(srv.get(&other, &key, 200).await["world"]["tick"], 1);
}

#[tokio::test]
async fn same_key_and_step_are_applied_once_under_contention() {
    let srv = Server::start(
        "world",
        &[("BOX_WORLD_WORKERS", "4"), ("BOX_WORLD_PARALLELISM", "2")],
    )
    .await;
    let key = json!({"creationKey":"a".repeat(64),"seed":42});
    let created = join_all((0..32).map(|_| srv.post("/sessions", "", key.clone(), 201))).await;
    assert!(created.iter().all(|v| v == &created[0]));
    let id = created[0]["sessionId"].as_str().unwrap();
    let admin = created[0]["adminToken"].as_str().unwrap();
    let root = format!("/sessions/{id}");
    let path = format!("{root}/step");
    let body = json!({"requestId":"retry-01","expectedRevision":0});
    let all = join_all((0..32).map(|_| srv.post(&path, admin, body.clone(), 200))).await;
    assert_eq!(all.iter().filter(|v| v["duplicate"] == false).count(), 1);
    assert!(all.iter().all(|v| v["revision"] == 1
        && v["world"]["tick"] == 1
        && v["receipt"] == all[0]["receipt"]));
    srv.post(
        &path,
        admin,
        json!({"requestId":"retry-01","expectedRevision":1}),
        409,
    )
    .await;
    srv.post(
        "/sessions",
        "",
        json!({"creationKey":key["creationKey"],"seed":43}),
        409,
    )
    .await;
    let mut revisions: Vec<_> = join_all((0..20).map(|_| srv.post(&path, admin, json!({}), 200)))
        .await
        .iter()
        .map(|v| v["revision"].as_u64().unwrap())
        .collect();
    revisions.sort_unstable();
    assert_eq!(revisions, (2..=21).collect::<Vec<_>>());
    let three = join_all((0..3).map(|_| srv.session())).await;
    assert_eq!(
        srv.post("/sessions", "", json!({}), 429).await["error"],
        "session_limit"
    );
    for (p, t) in three {
        assert_eq!(srv.get(&p, &t, 200).await["revision"], 0);
        srv.get(&p, admin, 401).await;
        srv.delete(&p, &t, 200).await;
    }
    let history = srv
        .get(
            &format!("{root}/history?after=0&limit=10&camera=0"),
            admin,
            200,
        )
        .await;
    assert_eq!(history["nextAfter"], 10);
    assert_eq!(history["frames"][0]["revision"], 1);
    assert!(history["frames"][0].get("cameraFrames").is_none());
    srv.delete(&root, admin, 200).await;
    srv.post("/sessions", "", key, 404).await;
    let journals = format!("/event-journals/{id}");
    let page = srv
        .get(&format!("{journals}/replay?after=19"), admin, 200)
        .await;
    assert_eq!(page["frames"].as_array().unwrap().len(), 2);
    assert_eq!(page["closed"], true);
    let fork = srv
        .post(
            &format!("{journals}/fork"),
            admin,
            json!({"revision":1}),
            201,
        )
        .await;
    assert_eq!(fork["world"], all[0]["world"]);
    assert_ne!(fork["adminToken"], admin);
    assert_eq!(fork["privateMemoryRestored"], false);
    let unknown = srv
        .client
        .post(format!("{}/sessions", srv.url))
        .header("x-3dbox-creation-replay-only", "1")
        .json(&json!({"creationKey":"b".repeat(64)}))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown.status(), 409);
}
#[tokio::test]
async fn websocket_scopes_delivery_and_revocation() {
    let srv = Server::start("world", &[]).await;
    let (p, admin) = srv.session().await;
    let current = srv.get(&p, &admin, 200).await;
    let agent = current["world"]["agents"][0]["id"].as_str().unwrap();
    let path = format!("{p}/agents/{agent}/credentials");
    let secret = srv.post(&path, &admin, json!({}), 201).await;
    let token = secret["agentToken"].as_str().unwrap();
    srv.get(&p, token, 403).await;
    srv.get(&format!("{p}/observations/{agent}"), token, 200)
        .await;
    let subscribe = |token: &str, encoding: &str| {
        Message::Text(json!({"type":"subscribe","sessionId":current["sessionId"],"afterRevision":0,"token":token,"encoding":encoding}).to_string().into())
    };
    let endpoint = srv.url.replace("http://", "ws://") + "/stream";
    let (mut agent_ws, _) = connect_async(&endpoint).await.unwrap();
    let (mut admin_ws, _) = connect_async(&endpoint).await.unwrap();
    let (mut observer_ws, _) = connect_async(&endpoint).await.unwrap();
    let observer = srv
        .post(&format!("{p}/observer/credentials"), &admin, json!({}), 201)
        .await;
    let observer = observer["observerToken"].as_str().unwrap();
    srv.post(&format!("{p}/step"), observer, json!({}), 403)
        .await;
    srv.get(&format!("{p}/observations/{agent}"), observer, 403)
        .await;
    agent_ws.send(subscribe(token, "delta-v1")).await.unwrap();
    admin_ws.send(subscribe(&admin, "delta-v1")).await.unwrap();
    observer_ws
        .send(subscribe(observer, "protobuf-v2"))
        .await
        .unwrap();
    macro_rules! next {
        ($name:ident) => {
            tokio::time::timeout(Duration::from_secs(5), $name.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
        };
    }
    macro_rules! text {
        ($name:ident) => {
            serde_json::from_str::<Value>(next!($name).to_text().unwrap()).unwrap()
        };
    }
    assert_eq!(text!(admin_ws)["encoding"], "delta-v1");
    assert_eq!(text!(agent_ws)["encoding"], "full-v1");
    assert!(next!(observer_ws).is_binary());
    assert_eq!(text!(agent_ws)["observation"]["self"]["id"], agent);
    srv.post(&format!("{p}/step"), &admin, json!({}), 200).await;
    let delta = text!(admin_ws);
    assert_eq!(delta["type"], "delta");
    assert_eq!(delta["baseRevision"], 0);
    let observation = text!(agent_ws);
    assert_eq!(observation["observation"]["tick"], 1);
    assert!(observation.get("world").is_none());
    assert!(next!(observer_ws).is_binary());
    srv.post(&path, &admin, json!({}), 201).await;
    assert!(next!(agent_ws).is_close());
    srv.get(&format!("{p}/observations/{agent}"), token, 401)
        .await;
    let stats = srv
        .get(&format!("{p}/observation-transport"), &admin, 200)
        .await;
    assert_eq!(stats["agent"]["streamMessages"], 2);
    assert_eq!(stats["agent"]["httpResponses"], 1);
}

#[tokio::test]
async fn session_paths_accept_one_trailing_slash() {
    let srv = Server::start("world", &[]).await;
    let (path, key) = srv.session().await;
    let path = format!("{path}/");
    assert_eq!(srv.get(&path, &key, 200).await["revision"], 0);
    srv.delete(&path, "", 401).await;
    srv.delete(&path, &key, 200).await;
    srv.get(&path, &key, 404).await;
}

#[tokio::test]
async fn repeated_polls_are_scoped_counted_and_invalidated() {
    let srv = Server::start("world", &[("BOX_WORLD_PARALLELISM", "1")]).await;
    let (p, admin) = srv.session().await;
    let state = srv.get(&p, &admin, 200).await;
    assert!(state.get("adminToken").is_none());
    let agent = state["world"]["agents"][0]["id"].as_str().unwrap();
    let second = state["world"]["agents"][1]["id"].as_str().unwrap();
    let path = format!("{p}/agents/{agent}/credentials");
    let creds = srv.post(&path, &admin, json!({}), 201).await;
    let token = creds["agentToken"].as_str().unwrap();
    let obs = format!("{p}/observations/{agent}");
    let with_device = format!("{obs}?include=device");
    let plain = srv.get(&obs, token, 200).await;
    let full = srv.get(&with_device, token, 200).await;
    assert!(plain.get("device").is_none());
    assert_eq!(full["device"]["profile"]["id"], agent);
    let replies = join_all(
        (0..24).map(|i| srv.get(if i % 2 == 0 { &obs } else { &with_device }, token, 200)),
    )
    .await;
    for (i, reply) in replies.iter().enumerate() {
        assert_eq!(reply, if i % 2 == 0 { &plain } else { &full })
    }
    let other = format!("{p}/observations/{second}");
    assert_eq!(srv.get(&other, &admin, 200).await["self"]["id"], second);
    srv.get(&other, token, 403).await;
    srv.get(&p, token, 403).await;
    srv.get(&p, "invalid", 401).await;
    let coordinator = format!("{p}/coordinator/observation");
    srv.get(&coordinator, &admin, 200).await;
    srv.get(&coordinator, token, 403).await;
    let stats = srv
        .get(&format!("{p}/observation-transport"), &admin, 200)
        .await;
    assert_eq!(stats["agent"]["httpResponses"], 26);
    let updated = srv.post(&path, &admin, json!({}), 201).await;
    srv.get(&with_device, token, 401).await;
    let token = updated["agentToken"].as_str().unwrap();
    assert_eq!(srv.get(&with_device, token, 200).await, full);
    let advanced = srv
        .post(&format!("{p}/step"), &admin, json!({"count":1}), 200)
        .await;
    assert_eq!(advanced["executed"], 1);
    let after = srv.get(&p, &admin, 200).await;
    assert_eq!(advanced["world"], after["world"]);
    assert_eq!(advanced["cameraFrames"], after["cameraFrames"]);
    assert!(after.get("executed").is_none());
    assert_eq!(
        srv.get(&with_device, token, 200).await["device"]["worldRevision"],
        1
    );
    assert_eq!(srv.get(&coordinator, &admin, 200).await["worldRevision"], 1);
    srv.delete(&p, &admin, 200).await;
    srv.get(&obs, token, 404).await;
}

#[cfg(unix)]
#[tokio::test]
async fn shutdown_finishes_all_active_journals_even_with_pending_subscriptions() {
    use std::{fs, process::Command};
    let mut srv = Server::start(
        "world",
        &[("BOX_WORLD_PARALLELISM", "1"), ("BOX_IO_THREADS", "1")],
    )
    .await;
    let runs = join_all((0..8).map(|_| srv.session())).await;
    let server = &srv;
    join_all(runs.iter().map(|(root, token)| async move {
        server
            .post(&format!("{root}/run"), token, json!({"speed":2}), 200)
            .await;
    }))
    .await;
    // A socket that has upgraded but has not supplied a subscription still
    // owns the World. It must not prevent shutdown from finishing journals.
    let ws = format!("{}/stream", srv.url.replace("http://", "ws://"));
    let (_pending, _) = connect_async(ws).await.unwrap();
    tokio::time::sleep(Duration::from_millis(180)).await;
    assert!(Command::new("kill")
        .args(["-TERM", &srv.child.id().to_string()])
        .status()
        .unwrap()
        .success());
    let result = tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            if let Some(exit) = srv.child.try_wait().unwrap() {
                break exit;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("world shutdown deadline");
    assert!(result.success());
    for (root, _) in runs {
        let id = root.strip_prefix("/sessions/").unwrap();
        let log =
            fs::read_to_string(srv.dir.path().join("logs").join(format!("{id}.jsonl"))).unwrap();
        assert!(log.ends_with('\n'));
        let mut lines = log.lines().rev();
        let close: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        let frame: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(close["payload"]["type"], "closed");
        assert_eq!(close["payload"]["reason"], "server_shutdown");
        assert_eq!(close["previous"], frame["hash"]);
        assert_eq!(frame["payload"]["type"], "frame");
        assert_eq!(close["payload"]["revision"], frame["payload"]["revision"]);
    }
}
