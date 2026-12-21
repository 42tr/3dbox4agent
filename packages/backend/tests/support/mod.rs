#![allow(dead_code)]
use reqwest::{Client, Method};
use serde_json::{json, Value};
use std::{
    net::TcpListener,
    process::{Child, Command, Stdio},
    time::Duration,
};
use tempfile::TempDir;
pub struct Server {
    pub child: Child,
    pub url: String,
    pub dir: TempDir,
    pub client: Client,
}
pub fn port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}
impl Server {
    pub async fn start(service: &str, settings: &[(&str, &str)]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let port = port();
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_threebox-backend"));
        for (key, _) in std::env::vars_os() {
            let name = key.to_string_lossy();
            if [
                "BOX_", "CONSOLE_", "WORLD_", "CONTROL_", "RUNNER_", "SCENE_", "GRPC_",
            ]
            .iter()
            .any(|p| name.starts_with(p))
            {
                cmd.env_remove(key);
            }
        }
        cmd.arg(service)
            .env("BOX_DATA_DIR", dir.path())
            .env("BOX_EVENT_JOURNAL_DIR", dir.path().join("logs"))
            .env("BOX_REPLAY_JOURNAL", "1")
            .env(format!("{}_PORT", service.to_uppercase()), port.to_string())
            .env("RUST_LOG", "warn")
            .stdout(Stdio::null());
        for &(k, v) in settings {
            cmd.env(k, v);
        }
        let mut server = Self {
            child: cmd.spawn().unwrap(),
            url: format!("http://127.0.0.1:{port}"),
            dir,
            client: Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(10))
                .build()
                .unwrap(),
        };
        for _ in 0..200 {
            if server
                .client
                .get(format!("{}/health", server.url))
                .send()
                .await
                .is_ok()
            {
                return server;
            }
            assert!(server.child.try_wait().unwrap().is_none(), "service exited");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("service did not become ready")
    }
    pub async fn request(
        &self,
        method: Method,
        path: &str,
        token: &str,
        value: Value,
        expected: u16,
    ) -> Value {
        let mut req = self.client.request(method, format!("{}{path}", self.url));
        if !token.is_empty() {
            req = req.bearer_auth(token)
        }
        if !value.is_null() {
            req = req.json(&value)
        }
        let response = req.send().await.unwrap();
        let status = response.status().as_u16();
        let value: Value = response.json().await.unwrap();
        assert_eq!(status, expected, "{path} returned {}", value["error"]);
        value
    }
    pub async fn post(&self, p: &str, k: &str, v: Value, status: u16) -> Value {
        self.request(Method::POST, p, k, v, status).await
    }
    pub async fn get(&self, p: &str, k: &str, status: u16) -> Value {
        self.request(Method::GET, p, k, Value::Null, status).await
    }
    pub async fn delete(&self, p: &str, k: &str, status: u16) -> Value {
        self.request(Method::DELETE, p, k, Value::Null, status)
            .await
    }
    pub async fn create(&self, v: Value) -> (String, String) {
        let res = self.post("/sessions", "", v, 201).await;
        (
            format!("/sessions/{}", res["sessionId"].as_str().unwrap()),
            res["adminToken"].as_str().unwrap().to_string(),
        )
    }
    pub async fn session(&self) -> (String, String) {
        self.create(json!({})).await
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}
