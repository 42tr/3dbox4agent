//! A fixed, model-free walkthrough. The operator may issue and revoke a
//! short-lived integration. All simulation calls use that integration alone.
use crate::common::*;
use axum::http::Method;
use reqwest::Client;
use serde_json::{json, Value};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::{sleep, timeout};
use uuid::Uuid;
fn id() -> String {
    Uuid::new_v4().to_string()
}
fn failure(status: u16, code: &str) -> ApiError {
    let code = if status == 401 || status == 403 || matches!(code, "forbidden" | "unauthorized") {
        "permission_denied"
    } else {
        match code {
            "world_worker_limit" => "session_limit",
            "integration_limit" | "session_limit" | "budget_exhausted" | "world_session_lost" => {
                code
            }
            _ => "service_unavailable",
        }
    };
    err(503, code)
}
#[derive(Clone)]
pub struct Demo(Arc<Agent>);
struct Agent {
    client: Client,
    control: String,
    operator: String,
    job: Mutex<Value>,
}
impl Demo {
    pub fn new(client: Client, control: String, operator: String) -> Self {
        Self(Arc::new(Agent {
            client,
            control,
            operator,
            job: Mutex::new(json!({"status":"idle","runs":[]})),
        }))
    }
    pub fn handle(&self, method: &Method) -> Api {
        let mut job = self.0.job.lock().unwrap();
        if method == Method::GET {
            return Ok(ok(&job));
        }
        if method != Method::POST {
            return Err(err(405, "method_not_allowed"));
        }
        if job["status"] != "running" {
            *job = json!({"status":"running","started_at":now(),"runs":[]});
            let agent = self.0.clone();
            tokio::spawn(async move { agent.execute().await });
        }
        Ok(response(202, &*job))
    }
}
impl Agent {
    async fn request(&self, method: Method, path: &str, body: Option<Value>) -> Api<Value> {
        let mut req = self
            .client
            .request(method, format!("{}{path}", self.control))
            .bearer_auth(&self.operator)
            .timeout(Duration::from_secs(10));
        if let Some(v) = body {
            req = req.json(&v)
        }
        let response = req.send().await.map_err(|_| failure(503, ""))?;
        let status = response.status();
        let value = response.json::<Value>().await.unwrap_or_default();
        if !status.is_success() {
            return Err(failure(status.as_u16(), s(&value["code"])));
        }
        Ok(value)
    }
    async fn execute(&self) {
        let mut enrollment = None;
        let result = timeout(Duration::from_secs(550), async {
            if self.request(Method::GET, "/world/health", None).await?["ok"] != true {
                return Err(failure(503, ""));
            }
            let created = self
                .request(
                    Method::POST,
                    "/runs/v1/integrations",
                    Some(json!({"label":"运输中断入门示例","transport_demo":true})),
                )
                .await?;
            enrollment = Some(s(&created["integration"]["id"]).to_owned());
            let caller = Mcp {
                agent: self,
                secret: s(&created["token"]),
            };
            for controller in ["nearest", "external"] {
                caller.experiment(controller).await?
            }
            Ok(())
        })
        .await
        .unwrap_or_else(|_| Err(failure(503, "")));
        let mut warn = false;
        if let Some(key) = enrollment {
            if !key.is_empty() {
                warn = self
                    .request(
                        Method::DELETE,
                        &format!("/runs/v1/integrations/{key}"),
                        None,
                    )
                    .await
                    .is_err()
            }
        }
        let mut job = self.job.lock().unwrap();
        if warn {
            job["cleanup_warning"] = true.into()
        }
        if let Err(e) = result {
            job["error"] = e.code().into();
            job["status"] = "failed".into()
        } else {
            job["status"] = "finished".into()
        }
        job["elapsed_ms"] = now().saturating_sub(u(&job["started_at"])).into();
    }
    fn update(&self, controller: &str, run: &Value) {
        let mut entry = select(
            run,
            &[
                "run_id",
                "status",
                "tick",
                "archive_status",
                "archive_start",
                "experiment_score",
                "result",
                "runtime_digest",
                "config",
            ],
        );
        entry["controller"] = controller.into();
        let mut job = self.job.lock().unwrap();
        let list = job["runs"].as_array_mut().unwrap();
        if let Some(current) = list.iter_mut().find(|r| r["controller"] == controller) {
            *current = entry
        } else {
            list.push(entry)
        }
    }
}
struct Mcp<'a> {
    agent: &'a Agent,
    secret: &'a str,
}
impl Mcp<'_> {
    async fn call(&self, tool: &str, args: Value) -> Api<Value> {
        let method = format!("box_{tool}");
        let key = id();
        let version = "2026-07-28";
        let body = json!({"jsonrpc":"2.0","id":key,"method":"tools/call","params":{"name":method,"arguments":args,
            "_meta":{"io.modelcontextprotocol/protocolVersion":version,"io.modelcontextprotocol/clientInfo":{"name":"transport-experiment","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}});
        for attempt in 0..3 {
            if attempt > 0 {
                sleep(Duration::from_millis(300 * attempt)).await
            }
            let response = self
                .agent
                .client
                .post(format!("{}/mcp/control", self.agent.control))
                .bearer_auth(self.secret)
                .json(&body)
                .header("accept", "application/json, text/event-stream")
                .header("mcp-protocol-version", version)
                .header("mcp-method", "tools/call")
                .header("mcp-name", &method)
                .timeout(Duration::from_secs(35))
                .send()
                .await;
            let Ok(response) = response else { continue };
            if !response.status().is_success() {
                return Err(failure(response.status().as_u16(), ""));
            }
            let sse = response
                .headers()
                .get("content-type")
                .and_then(|h| h.to_str().ok())
                .is_some_and(|v| v.contains("text/event-stream"));
            let Ok(text) = response.text().await else {
                continue;
            };
            let mut v = if sse {
                text.lines()
                    .filter_map(|line| {
                        serde_json::from_str::<Value>(line.strip_prefix("data:")?).ok()
                    })
                    .find(|m| m["id"] == key)
            } else {
                serde_json::from_str(&text).ok()
            }
            .filter(|m| m["id"] == key && m["result"].is_object())
            .ok_or_else(|| failure(503, ""))?;
            let value = v["result"]["structuredContent"].take();
            if v["result"]["isError"] != true {
                return Ok(value);
            }
            if value["code"] != "outcome_unknown" {
                return Err(failure(503, s(&value["code"])));
            }
        }
        Err(failure(503, ""))
    }
    async fn experiment(&self, controller: &str) -> Api<()> {
        let external = controller == "external";
        let mut run=self.call("create_run",json!({"request_id":id(),"scene_id":"industrial-park-v2",
            "objective":{"type":"scene_completed","instruction":if external{"运输中断评测 · 外部参考 Agent"}else{"运输中断评测 · 内置最近设备策略"}},
            "config":{"max_wall_seconds":300,"experiment":{"id":"transport-interruption-v1","controller":controller}}})).await?;
        self.agent.update(controller, &run);
        let run_id = run["run_id"].clone();
        let epoch = run["control_epoch"].clone();
        while run["status"] == "running" {
            let mut revision = run["world_revision"].clone();
            if external {
                let observation = self
                    .call("observe", json!({"run_id":run_id,"view":"coordinator"}))
                    .await?;
                revision = observation["world_revision"].clone();
                let tick = u(&observation["observation"]["tick"]);
                for t in array(&observation["observation"]["tasks"]) {
                    let distance = |a: &Value| {
                        (n(&a["x"]) - n(&t["target"][0])).powi(2)
                            + (n(&a["y"]) - n(&t["target"][1])).powi(2)
                    };
                    let Some(agent) = array(&t["candidates"]).iter().min_by(|a, b| {
                        distance(a)
                            .total_cmp(&distance(b))
                            .then_with(|| s(&a["id"]).cmp(s(&b["id"])))
                    }) else {
                        continue;
                    };
                    self.call("assign_task",json!({"run_id":run_id,"control_epoch":epoch,"request_id":id(),"expected_revision":revision,"task_id":t["id"],"agent_id":agent["id"]})).await?;
                    let result=self.call("submit_action",json!({"run_id":run_id,"control_epoch":epoch,"agent_id":agent["id"],"action":{"requestId":id(),"type":"execute_task","taskId":t["id"],"targetTick":tick+1,"expiresTick":tick+80}})).await?;
                    revision = result["world_revision"].clone()
                }
            }
            run=self.call("advance",json!({"run_id":run_id,"control_epoch":epoch,"request_id":id(),"expected_revision":revision,"max_ticks":100,"until":["task_finished","failure"]})).await?["run"].take();
            self.agent.update(controller, &run);
        }
        while run["status"] == "stopping" {
            sleep(Duration::from_millis(300)).await;
            run = self.call("get_run", json!({"run_id":run_id})).await?;
            self.agent.update(controller, &run)
        }
        if run["status"] != "completed" {
            return Err(err(503, "trial_failed"));
        }
        Ok(())
    }
}
