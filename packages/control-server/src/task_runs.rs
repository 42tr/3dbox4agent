use crate::run_store::{ControlCommand, StepCheckpoint, Store};
use crate::scene_catalog::{self, BUILTINS};
use anyhow::{anyhow, bail, ensure, Context, Result};
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{header, HeaderMap, Request, StatusCode},
    middleware::{self, Next},
    response::{
        sse::{Event, KeepAlive},
        IntoResponse, Response, Sse,
    },
    routing::{get, post},
    Json, Router,
};
use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

mod archive;
mod invitations;
mod recovery;
mod maze;
mod watch;
#[path = "leaderboard.rs"]
mod leaderboard;
#[path = "evaluations/mod.rs"]
mod evaluations;

const MAX_ARCHIVE_BYTES: usize = crate::artifact::MAX_BYTES;
const MAX_ARCHIVE_FRAMES: usize = 5000;
const GARDEN_ARCHIVE_FRAMES: usize = 5402; // initial + 3600 ticks + 1800 actions + exit assignment

const MAX_RUN_EVENTS: u64 = 50000;

static TRANSPORT_EXPERIMENT: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../world/experiments/transport-interruption-v1.json"
    ))
    .expect("embedded transport experiment")
});

static TRANSPORT_MULTI: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../world/experiments/transport-interruption-v2.json"
    ))
    .expect("embedded multi-seed transport experiment")
});

fn transport_score(snapshot: &Value, experiment: &Value) -> Result<Value> {
    let multi = experiment["id"] == TRANSPORT_MULTI["id"];
    let preset = if multi { &*TRANSPORT_MULTI } else { &*TRANSPORT_EXPERIMENT };
    ensure!(
        snapshot["experimentId"] == preset["id"],
        "world_experiment_unavailable"
    );
    let world = &snapshot["world"];
    let events = world["events"]
        .as_array()
        .context("invalid_world_response")?;
    let fault = events.iter().find(|e| {
        e["kind"] == "device_fault"
            && e["targeted"] == true
            && e["tick"] == preset["fault_tick"]
            && if multi { e["taskId"] == preset["task_id"] } else { e["agentId"] == preset["agent_id"] }
    });
    let recovery = snapshot["metrics"]["faultRecovery"]["records"]
        .as_array()
        .and_then(|rows| {
            rows.iter().find(|r| {
                r["taskId"] == preset["task_id"]
                    && r["faultTick"] == preset["fault_tick"]
                    && fault.is_some_and(|e| r["failedAgentId"] == e["agentId"])
            })
        });
    let assigned = recovery.and_then(|r| {
        events.iter().find(|e| {
            e["kind"] == "task_assigned"
                && e["taskId"] == preset["task_id"]
                && e["tick"] == r["assignedTick"]
                && e["agentId"] == r["replacementAgentId"]
                && e["seq"].as_u64() > fault.and_then(|f| f["seq"].as_u64())
        })
    });
    let mark = |event: &Value| json!({"seq":event["seq"],"tick":event["tick"],"agent_id":event["agentId"]});
    Ok(json!({
        "completed": world["done"] == true && world["failed"] != true,
        "total_ticks": world["tick"],
        "interrupted": fault.is_some_and(|e| e["taskId"] == preset["task_id"]),
        "fault": fault.map(mark), "reassignment": assigned.map(mark),
        "reassignment_delay": recovery.map(|r| &r["assignmentDelay"])
    }))
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}
pub fn hash(s: &str) -> String {
    crate::hex(&Sha256::digest(s.as_bytes()))
}
fn secret() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}
fn field<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key].as_str().ok_or_else(|| anyhow!("invalid_{key}"))
}
fn terminal(r: &Value) -> bool {
    matches!(
        r["status"].as_str(),
        Some("completed" | "cancelled" | "failed" | "timeout")
    )
}
pub fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
        .filter(|s| !s.is_empty())
}
static TOOL_DEFINITIONS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../control/schemas/task-tools.v1.json"))
        .expect("embedded tool schema")
});
// Never include user paths, arbitrary errors, request bodies or credentials in logs.
fn log_code(e: &anyhow::Error) -> String {
    let code = e.to_string();
    if code.len() <= 48 && code.bytes().all(|c| c.is_ascii_lowercase() || c == b'_') {
        code
    } else {
        "internal_error".to_owned()
    }
}

fn log_tool(channel: &str, name: &str, start: std::time::Instant, result: &Result<Value>) {
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let tool = TOOL_DEFINITIONS.iter().find(|t| t["name"] == name)
        .and_then(|t| t["name"].as_str()).unwrap_or("unknown");
    match result {
        Err(error) => tracing::warn!(channel, tool, elapsed_ms, code=log_code(error), "agent tool failed"),
        Ok(value) => {
            let run_id = value["run_id"].as_str().or_else(|| value["run"]["run_id"].as_str());
            if elapsed_ms >= 250 {
                tracing::warn!(channel, tool, elapsed_ms, run_id, "slow agent tool");
            } else {
                tracing::debug!(channel, tool, elapsed_ms, run_id, "agent tool");
            }
        }
    }
}

pub fn tool_definitions() -> Vec<Value> {
    TOOL_DEFINITIONS.clone()
}
const PARK_SCENE: &str = "industrial-park-v2";
const CONTENTION_SCENE: &str = "industrial-park-contention-v1";

fn builtin(id: &str) -> Result<&'static scene_catalog::Builtin> {
    scene_catalog::find(id).context("scene_not_supported")
}
fn scene(id: &str) -> Result<Value> {
    Ok(builtin(id)?.scene.clone())
}

fn device_roles<'a>(scenes: impl IntoIterator<Item = &'a Value>) -> std::collections::BTreeSet<&'a str> {
    scenes.into_iter()
        .flat_map(|scene| scene["agents"].as_array().into_iter().flatten())
        .filter_map(|agent| agent["role"].as_str())
        .collect()
}

// Custom suites pin the two endpoints, all other park properties remain embedded.
fn run_scene(id: &str, config: &Value) -> Result<Value> {
    let mut sc = scene(id)?;
    if let Some(route) = config.get("transport_route") {
        ensure!(id == PARK_SCENE && config["experiment"]["id"] == TRANSPORT_MULTI["id"], "invalid_transport_template");
        sc["resource"] = route.clone();
        for task in sc["tasks"].as_array_mut().context("invalid_transport_tasks")? {
            if task["id"] != "inspect" { task["target"] = route["site"].clone(); }
        }
    }
    Ok(sc)
}

// The same bounded schema validation is used for MCP, HTTP and stdio.
pub fn validate(value: &Value, schema: &Value) -> Result<()> {
    if let Some(choices) = schema["oneOf"].as_array() {
        ensure!(
            choices
                .iter()
                .filter(|s| validate(value, s).is_ok())
                .count()
                == 1,
            "invalid_arguments"
        );
        return Ok(());
    }
    if let Some(values) = schema["enum"].as_array() {
        ensure!(values.contains(value), "invalid_arguments")
    }
    match schema["type"].as_str() {
        Some("object") => {
            let map = value.as_object().context("invalid_arguments")?;
            let props = schema["properties"].as_object().context("invalid_schema")?;
            for key in schema["required"].as_array().into_iter().flatten() {
                ensure!(
                    map.contains_key(key.as_str().unwrap()),
                    "missing_{}",
                    key.as_str().unwrap()
                )
            }
            for (key, v) in map {
                let s = props
                    .get(key)
                    .ok_or_else(|| anyhow!("unknown_argument_{key}"))?;
                validate(v, s)?;
            }
        }
        Some("string") => {
            let s = value.as_str().context("invalid_arguments")?;
            ensure!(
                s.len() >= schema["minLength"].as_u64().unwrap_or(0) as usize
                    && s.len() <= schema["maxLength"].as_u64().unwrap_or(8192) as usize,
                "invalid_arguments"
            );
            if schema.get("pattern").is_some() {
                ensure!(
                    s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'),
                    "invalid_identifier"
                )
            }
        }
        Some("integer" | "number") => {
            if schema["type"] == "integer" {
                ensure!(value.as_u64().is_some(), "invalid_arguments")
            };
            let n = value.as_f64().context("invalid_arguments")?;
            ensure!(
                n >= schema["minimum"].as_f64().unwrap_or(0.0)
                    && n <= schema["maximum"].as_f64().unwrap_or(9007199254740991.0)
                    && schema["exclusiveMaximum"].as_f64().is_none_or(|max| n < max),
                "invalid_arguments"
            )
        }
        Some("boolean") => ensure!(value.is_boolean(), "invalid_arguments"),
        Some("array") => {
            let a = value.as_array().context("invalid_arguments")?;
            ensure!(
                a.len() >= schema["minItems"].as_u64().unwrap_or(0) as usize
                    && a.len() <= schema["maxItems"].as_u64().unwrap_or(200) as usize,
                "invalid_arguments"
            );
            for v in a {
                validate(v, &schema["items"])?
            }
        }
        _ => bail!("invalid_schema"),
    };
    Ok(())
}

#[derive(Clone)]
pub struct Principal {
    pub id: String,
    pub operator: bool,
    pub scopes: Value,
}
#[derive(Clone)]
pub struct RunService {
    pub store: Store,
    client: Client,
    world: Arc<str>,
    operator_hash: Option<String>,
    console_url: String,
    locks: Arc<Mutex<BTreeMap<String, Arc<AsyncMutex<()>>>>>,
    create_lock: Arc<AsyncMutex<()>>,
    data_dir: PathBuf,
    rate_windows: Arc<Mutex<BTreeMap<String, (u64, u32)>>>,
    streams: Arc<tokio::sync::Semaphore>,
}
impl RunService {
    pub fn open(client: Client, world: Arc<str>) -> Result<Self> {
        let data_dir = PathBuf::from(
            env::var("BOX_CONTROL_DATA_DIR")
                .or_else(|_| env::var("BOX_RUNNER_DATA_DIR"))
                .unwrap_or_else(|_| ".3dbox/control".into()),
        );
        let store = Store::open(&data_dir)?;
        let console_url =
            env::var("BOX_CONSOLE_URL").unwrap_or_else(|_| "http://127.0.0.1:8780".into());
        let url = reqwest::Url::parse(&console_url)?;
        ensure!(
            matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            "invalid BOX_CONSOLE_URL"
        );
        Ok(Self {
            store,
            client,
            world,
            operator_hash: env::var("BOX_RUNNER_OPERATOR_TOKEN")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(|s| hash(&s)),
            console_url,
            locks: Default::default(),
            create_lock: Default::default(),
            data_dir,
            rate_windows: Default::default(),
            streams: Arc::new(tokio::sync::Semaphore::new(64)),
        })
    }
    pub fn authenticate(&self, token: &str) -> Result<Principal> {
        let digest = hash(token);
        if self
            .operator_hash
            .as_ref()
            .is_some_and(|h| bool::from(h.as_bytes().ct_eq(digest.as_bytes())))
        {
            return Ok(Principal {
                id: "operator".into(),
                operator: true,
                scopes: json!({}),
            });
        }
        for (h, b) in self.store.integrations()? {
            if bool::from(h.as_bytes().ct_eq(digest.as_bytes()))
                && b["revoked"] != true
                && b["expires_at"].as_u64().unwrap_or(0) > now()
            {
                return Ok(Principal {
                    id: field(&b, "id")?.into(),
                    operator: false,
                    scopes: b,
                });
            }
        }
        bail!("unauthorized")
    }
    fn authorized(&self, p: &Principal, id: &str) -> Result<Value> {
        let r = self.store.run(id).map_err(|_| anyhow!("run_not_found"))?;
        ensure!(p.operator || r["owner_id"] == p.id, "forbidden");
        Ok(r)
    }
    fn lock(&self, id: &str) -> Arc<AsyncMutex<()>> {
        self.locks
            .lock()
            .unwrap()
            .entry(id.into())
            .or_default()
            .clone()
    }
    pub fn summary(&self, r: &Value) -> Value {
        if evaluations::custom(r) {
            return evaluations::public_summary(r);
        }
        self.summarize(r.clone())
    }
    fn summarize(&self, mut out: Value) -> Value {
        if invitations::is_trial(&out) || maze::enabled(&out) {
            out["budget"] = invitations::budget(&out);
        }
        let finished = terminal(&out);
        let stopping = out["status"] == "stopping";
        let maze_actions = maze::enabled(&out).then(|| maze::next_actions(&out));
        let can_observe = out["session"]["observer_token"].is_string() && !finished;
        let link = watch::path(&out);
        let o = out.as_object_mut().unwrap();
        for key in [
            "session",
            "creation_key",
            "creation_expires_at",
            "credentials",
            "scene",
            "scene_prompt",
            "maze_state",
            "assessment",
            "last_world_event",
            "require_maintenance_evidence",
        ] {
            o.remove(key);
        }
        if !finished && !stopping {
            o.remove("maze_score");
            o.remove("experiment_score");
            o.remove("maintenance_order");
            o.remove("maintenance_contention");
        }
        if out["config"]["experiment"].is_object() && finished {
            out["runtime_digest"] = json!(leaderboard::runtime_digest(&out));
        }
        out["console_url"] = json!(format!("{}{link}", self.console_url.trim_end_matches('/')));
        out["can_observe"] = json!(can_observe);
        out["next_actions"] = if finished {
            json!(["box_get_events"])
        } else if out["phase"] == "paused" {
            json!(["box_resume_run"])
        } else if out["executor_kind"] == "builtin_nearest" {
            json!(["box_advance"])
        } else if let Some(actions) = maze_actions {
            if stopping { json!(["box_get_run"]) } else { actions }
        } else {
            json!([
                "box_observe",
                "box_assign_task",
                "box_submit_action",
                "box_advance"
            ])
        };
        out
    }
    pub fn list(&self, p: &Principal) -> Result<Value> {
        let mut runs = if p.operator {
            self.store.runs()?
        } else {
            self.store.runs_by_owner(&p.id)?
        };
        // Keep the body-level ownership check as well, including for imported rows.
        runs.retain(|r| p.operator || r["owner_id"] == p.id);
        for run in &mut runs {
            *run = if p.operator {
                self.summarize(run.take())
            } else {
                self.summary(run)
            };
        }
        let mut result = Value::Object(Default::default());
        result["runs"] = Value::Array(runs);
        Ok(result)
    }
    fn summary_page(&self, p: &Principal, q: ListQuery) -> Result<Value> {
        let limit = q.limit.unwrap_or(50);
        ensure!((1..=100).contains(&limit), "invalid_run_limit");
        let owner = (!p.operator).then_some(p.id.as_str());
        let mut runs = self.store.run_page(owner, q.before.as_deref(), limit + 1)?;
        let more = runs.len() > limit;
        runs.truncate(limit);
        let next = more.then(|| runs[limit - 1]["run_id"].clone());
        Ok(json!({"runs":runs, "next_before":next}))
    }
    // The Console shows only the selected row's progress. Resolve a baseline
    // independently of the current page and never expose it to an integration.
    fn panel(&self, p: &Principal, id: &str) -> Result<Value> {
        ensure!(p.operator, "forbidden");
        self.panel_data(self.authorized(p, id)?)
    }
    fn panel_data(&self, run: Value) -> Result<Value> {
        let mut run = self.summarize(run);
        run.as_object_mut().unwrap().remove("baseline");
        let experiment = run["config"]["experiment"].clone();
        let exploration = if maze::enabled(&run) { Some(json!({
            "maze_mode":"explore","seed":run["config"]["seed"],
            "maze_difficulty":maze::run_level(&run)?.id
        })) } else { None };
        if terminal(&run) && experiment["controller"] == "external" {
            if let (Some(key), Some(digest)) = (experiment["id"].as_str(), run["runtime_digest"].as_str()) {
                let baseline = self.store.latest_baseline(key, |candidate| {
                    candidate["config"]["seed"] == run["config"]["seed"]
                        && leaderboard::runtime_digest(candidate).as_deref() == Some(digest)
                })?;
                if let Some(row) = baseline {
                    run["baseline"] = json!({
                        "run_id":row["run_id"], "archive_status":row["archive_status"],
                        "config":{"experiment":row["config"]["experiment"]},
                        "experiment_score":row["experiment_score"]
                    });
                }
            }
        }
        run.as_object_mut().unwrap().retain(|key, _| matches!(key.as_str(),
            "run_id" | "objective" | "owner_label" | "phase" | "status" | "tick" |
            "world_revision" | "control_epoch" | "event_cursor" | "archive_status" |
            "can_observe" | "conditions" | "result" | "reason" | "experiment_score" | "baseline" | "maze_score"
        ));
        if experiment.is_object() {
            run["config"] = json!({"experiment":experiment});
        } else if let Some(config) = exploration {
            run["config"] = config;
        }
        Ok(run)
    }
    pub fn capabilities(&self, p: &Principal) -> Value {
        self.scene_capabilities(p, None)
    }
    fn scene_capabilities(&self, p: &Principal, requested: Option<&str>) -> Value {
        let scenes = BUILTINS.iter()
            .map(|item| &item.scene)
            .filter(|scene| requested.is_none_or(|id| scene["id"] == id))
            .filter(|scene| p.operator || p.scopes["scenes"].as_array().is_some_and(|ids| ids.contains(&scene["id"])))
            .map(|scene| {
                let mut view = scene.clone();
                if !p.operator && scene["id"] == maze::GARDEN {
                    view.as_object_mut().unwrap().remove("obstacles");
                    view["execution_modes"] = json!(["primitive"]);
                    view["direction_only"] = json!(true);
                }
                view
            }).collect::<Vec<_>>();
        let experiments: Vec<_> = [&*TRANSPORT_EXPERIMENT].into_iter()
            .filter(|e| scenes.iter().any(|s| s["id"] == e["scene_id"]))
            .collect();
        json!({"version":1,"evaluation_protocols":[evaluations::PROTOCOL],"scenes":scenes,"experiments":experiments,"execution_modes":["agent","primitive"],"dispatch_modes":["external"],"objectives":["all_tasks_done","scene_completed"],"limits":{"max_ticks_per_call":100,"max_wall_ms_per_call":2000,"max_ticks":10000},"permissions":p.scopes,"tools":tool_definitions(),"workflow":"create_run → observe(coordinator) → assign_task → submit_action → advance → repeat until get_run.status is terminal. Agent thinking does not advance simulation."})
    }
    async fn world(
        &self,
        method: &str,
        route: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> Result<Value> {
        let mut req = self
            .client
            .request(method.parse()?, format!("{}{}", self.world, route))
            .timeout(Duration::from_secs(8));
        if let Some(t) = token {
            req = req.bearer_auth(t)
        };
        if let Some(mut b) = body {
            // Internal transport hint, not part of the signed creation payload.
            if method == "POST"
                && route == "/sessions"
                && b.as_object_mut().and_then(|v| v.remove("creationReplayOnly")) == Some(json!(true))
            {
                req = req.header("x-3dbox-creation-replay-only", "1");
            }
            req = req.json(&b)
        };
        let response = req.send().await.map_err(|_| anyhow!("outcome_unknown"))?;
        let status = response.status();
        let value: Value = response
            .json()
            .await
            .map_err(|_| anyhow!("outcome_unknown"))?;
        if !status.is_success() {
            let code = value["error"].as_str().unwrap_or("world_response_failed");
            if code == "session_not_found" || code == "world_process_exited" {
                bail!("world_session_lost")
            };
            if status.is_server_error()
                && !["world_step_failed", "journal_write_failed"].contains(&code)
            {
                bail!("outcome_unknown")
            }
            bail!("{code}")
        };
        Ok(value)
    }
    async fn session_request(
        &self,
        r: &Value,
        method: &str,
        path: &str,
        token: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        self.world(
            method,
            &format!("/sessions/{}{}", field(&r["session"], "id")?, path),
            Some(token),
            body,
        )
        .await
    }
    async fn snapshot(&self, r: &Value) -> Result<Value> {
        self.session_request(r, "GET", "", field(&r["session"], "admin_token")?, None)
            .await
    }
    // Other integrations and evaluations may inspect complete metrics and evidence.
    fn use_progress_view(run: &Value) -> bool {
        maze::enabled(run) || invitations::is_trial(run)
    }
    async fn progress_snapshot(&self, r: &Value) -> Result<Value> {
        if !Self::use_progress_view(r) {
            return self.snapshot(r).await;
        }
        let offset = r["last_world_event"].as_u64().unwrap_or(0);
        self.session_request(r, "GET", &format!("?progressEventsAfter={offset}"),
            field(&r["session"], "admin_token")?, None).await
    }
    fn writable(&self, r: &Value, input: &Value) -> Result<()> {
        ensure!(
            r["status"] == "running" && r["phase"] != "paused",
            "run_not_writable"
        );
        ensure!(
            r["control_epoch"] == input["control_epoch"],
            "control_epoch_conflict"
        );
        ensure!(
            now() < r["deadline"].as_u64().unwrap_or(0),
            "budget_exhausted"
        );
        Ok(())
    }
    fn record_snapshot(&self, id: &str, snapshot: &Value) -> Result<Value> {
        self.record_progress(id, snapshot, None)
    }
    fn record_progress(&self, id: &str, snapshot: &Value, checkpoint: Option<StepCheckpoint<'_>>) -> Result<Value> {
        let world = &snapshot["world"];
        let events = world["events"].as_array().context("invalid_world_response")?;
        let offset = snapshot["eventOffset"].as_u64().unwrap_or(0) as usize;
        self.store.edit_event(id, "world.updated", checkpoint, |r| {
            let from = r["last_world_event"].as_u64().unwrap_or(0) as usize;
            ensure!(offset <= from, "invalid_world_response");
            r["world_revision"] = snapshot["revision"].clone();
            r["tick"] = world["tick"].clone();
            r["last_world_event"] = json!(offset + events.len());
            if let Some(count) = snapshot["actionCount"].as_u64()
                .or_else(|| world["actions"].as_array().map(|a| a.len() as u64)) {
                r["actions_used"] = count.into();
            }
            if maze::enabled(r) { maze::record(r, world)?; }
            if r["require_maintenance_evidence"] == true {
                ensure!(snapshot["maintenanceOrder"]["version"] == 1, "world_maintenance_evidence_unavailable");
            }
            if let Some(order) = snapshot.get("maintenanceOrder") { r["maintenance_order"] = order.clone(); }
            if r["scene_id"] == CONTENTION_SCENE {
                ensure!(snapshot["maintenanceContention"]["version"] == 1
                    && snapshot["maintenanceContention"]["orders"].as_array().is_some_and(|rows| rows.len() == 2),
                    "world_maintenance_evidence_unavailable");
                r["maintenance_contention"] = snapshot["maintenanceContention"].clone();
            }
            if r["config"]["experiment"].is_object() { r["experiment_score"] = transport_score(snapshot, &r["config"]["experiment"])?; }
            let ids=r["objective"]["task_ids"].as_array().cloned().unwrap_or_default();let tasks=world["tasks"].as_array().context("invalid_world_response")?;
            r["conditions"]=json!(ids.iter().map(|id|json!({"task_id":id,"done":tasks.iter().any(|t|t["id"]==*id&&t["status"]=="done")})).collect::<Vec<_>>());
            Ok(json!({"events":events.get(from-offset..).unwrap_or_default()}))
        })
    }
    async fn evaluate(&self, id: &str, snapshot: &Value, custom: bool) -> Result<bool> {
        if custom {
            return evaluations::sync(self, &self.store.run(id)?, snapshot, None).await;
        }
        self.check_objective(id, snapshot, &self.record_snapshot(id, snapshot)?)
    }
    fn check_objective(&self, id: &str, snapshot: &Value, run: &Value) -> Result<bool> {
        if run["status"] != "running" {
            return Ok(terminal(run) || run["status"] == "stopping");
        }
        let all = run["conditions"]
            .as_array()
            .is_some_and(|a| !a.is_empty() && a.iter().all(|c| c["done"] == true));
        let done = if run["objective"]["type"] == "scene_completed" {
            snapshot["world"]["done"] == true
        } else {
            all
        };
        let exhausted = run["scene_id"] == CONTENTION_SCENE && run["maintenance_contention"]["stockExhausted"] == true;
        let satisfied_subset = run["objective"]["type"] == "all_tasks_done" && all && exhausted;
        let world_failed = (snapshot["world"]["failed"] == true && !satisfied_subset)
            || snapshot.get("simulationError").is_some()
            || snapshot.get("sessionError").is_some();
        let required_tasks = run["objective"]["task_ids"].as_array().context("objective_unsupported")?;
        let missing_review = run["maintenance_contention"]["orders"].as_array().is_some_and(|orders|
            orders.iter().any(|order| required_tasks.contains(&order["verificationTaskId"]) && order["status"] != "accepted")
        );
        let missing_evidence = done && (missing_review || (run["require_maintenance_evidence"] == true
            && run["objective"]["type"] == "scene_completed" && run["maintenance_order"]["status"] != "accepted"));
        let missing_interruption = done && run["config"]["experiment"]["id"] == TRANSPORT_MULTI["id"]
            && (run["experiment_score"]["interrupted"] != true || !run["experiment_score"]["reassignment"].is_object());
        let missing_crossing = done && maze::enabled(run)
            && (!all || !maze::crossed_gate(&snapshot["world"]));
        let failed = world_failed || missing_evidence || missing_interruption || missing_crossing;
        if done || failed {
            let reason = if world_failed && exhausted && snapshot.get("simulationError").is_none() && snapshot.get("sessionError").is_none() {
                "spare_part_exhausted"
            } else if maze::enabled(run) && snapshot["world"]["failed"] == true
                && snapshot.get("sessionError").is_none() && snapshot.get("simulationError").is_none()
                && snapshot["world"]["agents"][0]["battery"].as_f64().is_some_and(|v| v <= 5.0)
            {
                "low_battery"
            } else if world_failed { "world_failed" } else if missing_evidence {
                "maintenance_evidence_incomplete"
            } else if missing_interruption { "transport_interruption_missing" }
            else if missing_crossing { "maze_exit_not_crossed" } else { "objective_satisfied" };
            self.store.edit(id, |r| {
                if r["status"] == "running" {
                    r["status"] = json!("stopping");
                    r["outcome"] = json!(if failed { "failed" } else { "completed" });
                    r["phase"] = json!("archiving");
                    r["control_epoch"] = json!(r["control_epoch"].as_u64().unwrap() + 1);
                    r["result"] = json!({"success":!failed,"conditions":r["conditions"],"tick":snapshot["world"]["tick"],
                        "world_revision":snapshot["revision"],"objective_hash":r["objective_hash"],"reason":reason});
                    maze::finish(r)?;
                }
                Ok(())
            }, "objective.evaluated", json!({"success":!failed,"reason":reason}))?;
            return Ok(true);
        };
        Ok(false)
    }

    fn rate_limit(&self, key: &str, limit: u32) -> Result<()> {
        let mut windows = self.rate_windows.lock().unwrap();
        let second = now();
        let window = windows.entry(key.to_owned()).or_insert((second, 0));
        if window.0 != second {
            *window = (second, 0)
        }
        ensure!(window.1 < limit, "rate_limited");
        window.1 += 1;
        Ok(())
    }
    pub async fn call(&self, p: &Principal, name: &str, input: Value) -> Result<Value> {
        let start = std::time::Instant::now();
        let result = self.dispatch(p, name, input).await;
        log_tool("control", name, start, &result);
        result
    }
    async fn dispatch(&self, p: &Principal, name: &str, input: Value) -> Result<Value> {
        self.rate_limit(&p.id, 120)?;
        let schema = TOOL_DEFINITIONS
            .iter()
            .find(|t| t["name"] == name)
            .context("unknown_tool")?;
        validate(&input, &schema["inputSchema"])?;
        if name == "box_get_capabilities" {
            let scene_id = input["scene_id"].as_str();
            let mut result = self.scene_capabilities(p, scene_id);
            if scene_id == Some(maze::GARDEN) {
                result["execution_modes"] = json!(["primitive"]);
                result["workflow"] = json!(invitations::tour_instructions().collect::<Vec<_>>().join("\n"));
            }
            ensure!(input.get("maze_difficulty").is_none() || input["maze_mode"] == "explore", "invalid_maze_config");
            if input["maze_mode"] == "explore" {
                ensure!(scene_id == Some(maze::GARDEN) && input.get("scene_request_id").is_none()
                    && result["scenes"][0].is_object(), "scene_not_supported");
                let level = maze::difficulty(input["maze_difficulty"].as_str())?;
                result["maze_difficulties"] = maze::TEMPLATE["difficulties"].clone();
                result["scenes"] = json!([{"id":maze::GARDEN,"name":maze::TEMPLATE["name"],
                    "maze_mode":"explore","maze_difficulty":level.id,"objective":maze::TEMPLATE["objective"]}]);
                result["execution_modes"] = json!(["primitive"]);
                result["objectives"] = json!(["scene_completed"]);
                result["physics_modes"] = json!(["kinematic"]);
                result["workflow"] = json!(format!("{}\n{}", level.description(), maze::instructions().collect::<Vec<_>>().join("\n")));
            }
            if let Some(request) = input["scene_request_id"].as_str() {
                result["scenes"] = json!([invitations::describe_scene(
                    self, p, request, scene_id.context("invalid_arguments")?
                )?]);
            }
            if scene_id.is_some() {
                ensure!(result["scenes"][0].is_object(), "scene_not_supported");
            }
            return Ok(result);
        }
        if name == "box_create_run" {
            return self.create(p, input).await;
        }
        match name {
            "box_list_evaluation_trials" => return leaderboard::work(self, p, &input),
            "box_start_evaluation_trial" => {
                return leaderboard::start(
                    self,
                    p,
                    field(&input, "trial_id")?,
                    input["protocol"].as_str(),
                )
                .await
            }
            "box_report_evaluation_usage" => return leaderboard::usage(self, p, input),
            _ => {}
        }
        let id = field(&input, "run_id")?.to_string();
        let r = self.authorized(p, &id)?;
        if evaluations::custom(&r) {
            if p.operator {
                ensure!(
                    matches!(name, "box_get_run" | "box_get_events" | "box_cancel_run"),
                    "forbidden"
                );
            } else {
                ensure!(
                    matches!(
                        name,
                        "box_get_run"
                            | "box_observe"
                            | "box_assign_task"
                            | "box_submit_action"
                            | "box_advance"
                            | "box_cancel_run"
                            | "box_resume_run"
                    ),
                    "evaluation_tool_not_allowed"
                );
            }
        }
        // A write or observation already updates last_active in its event transaction.
        if !p.operator && r["status"] == "running" && matches!(name, "box_get_run" | "box_get_events")
            && !invitations::is_trial(&r) && r["last_active"].as_u64() != Some(now()) {
            self.store.edit(
                &id,
                |r| {
                    r["last_active"] = json!(now());
                    Ok(())
                },
                "",
                Value::Null,
            )?;
        }
        let result = async {
            match name {
                "box_get_run" => {
                    let mut view = if p.operator { self.summarize(r.clone()) } else { self.summary(&r) };
                    if !p.operator && !evaluations::custom(&r) && r["status"] == "running" {
                        self.describe_pending(&r, &mut view)?;
                    }
                    Ok(view)
                }
                "box_get_events" => {
                    let mut events = self.store.events(
                        &id,
                        input["after_seq"].as_u64().unwrap_or(0),
                        input["limit"].as_u64().unwrap_or(100),
                    )?;
                    if !p.operator {
                        for event in &mut events {
                            if event["kind"] == "world.updated" {
                                event["payload"] = json!({"scope":"console_only"})
                            }
                        }
                    }
                    let next = events
                        .last()
                        .map(|e| e["seq"].clone())
                        .unwrap_or_else(|| json!(input["after_seq"].as_u64().unwrap_or(0)));
                    Ok(json!({"events":events,"next_cursor":next,"event_cursor":r["event_cursor"]}))
                }
                "box_observe" => {
                    let _guard = self.lock(&id).lock_owned().await;
                    self.observe(p, &id, &input).await
                }
                "box_cancel_run" if evaluations::custom(&r) => {
                    let _guard = self.lock(&id).lock_owned().await;
                    self.interrupt(p, name, &input)
                }
                "box_cancel_run" | "box_pause_run" => self.interrupt(p, name, &input),
                _ => {
                    let _guard = self.lock(&id).lock_owned().await;
                    self.command(p, name, &input).await
                }
            }
        }
        .await;
        if result
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string() == "world_session_lost")
        {
            self.fail(&id, "world_session_lost")?;
        }
        result
    }
    async fn observe(&self, p: &Principal, id: &str, input: &Value) -> Result<Value> {
        let r = self.authorized(p, id)?;
        let record = r["event_cursor"].as_u64().unwrap_or(0) < MAX_RUN_EVENTS;
        let mut payload = json!({"tool":"box_observe","call_id":Uuid::new_v4(),"view":input["view"],"agent_id":input["agent_id"],"actor_id":p.id});
        if record {
            self.store
                .edit(id, |_| Ok(()), "tool.started", payload.clone())?;
        }
        let result: Result<Value> = async {
            ensure!(!terminal(&r), "run_not_writable");
            if evaluations::custom(&r) {return evaluations::observe(self, &r, input);}
            if maze::enabled(&r) {
                ensure!(input["view"] == "agent" && input["agent_id"] == "rover-1"
                    && input["include_device"] != true, "maze_local_view_only");
                self.check_agent(p, &r, "rover-1")?;
                return Ok(json!({"run_id":id,"world_revision":r["world_revision"],
                    "control_epoch":r["control_epoch"],"observation":r["maze_state"]["observation"]}));
            }
            let include = if input["include_device"] == true { "?include=device" } else { "" };
            let (agent, path) = if input["view"] == "agent" || input["view"] == "equipment" {
                let agent = field(input, "agent_id")?;
                self.check_agent(p, &r, agent)?;
                let path = if input["view"] == "equipment" {
                    format!("/agents/{agent}/equipment-commands")
                } else {
                    format!("/observations/{agent}{include}")
                };
                (Some(agent), path)
            } else {
                ensure!(p.operator || p.scopes["coordinator"] == true, "forbidden");
                (None, format!("/coordinator/observation{include}"))
            };
            let token = self.credential(id, agent).await?;
            let observation = self.session_request(&r, "GET", &path, &token, None).await?;
            Ok(json!({"run_id":id,"world_revision":r["world_revision"],"control_epoch":r["control_epoch"],"observation":observation}))
        }.await;
        let mut result = result;
        if let Err(error) = &result {
            if record {
                payload["code"] = json!(error.to_string());
                self.store.edit(id, |_| Ok(()), "tool.failed", payload)?;
            }
        } else if let Ok(value) = &mut result {
            let updated = self.store.edit(
                id,
                |r| {
                    if !p.operator {
                        r["last_active"] = json!(now());
                    }
                    Ok(())
                },
                if record { "tool.observed" } else { "" },
                payload,
            )?;
            if (invitations::is_trial(&updated) || maze::enabled(&updated)) && !evaluations::custom(&updated) {
                value["budget"] = invitations::budget(&updated);
            }
        }
        result
    }
    fn check_agent(&self, p: &Principal, r: &Value, agent: &str) -> Result<()> {
        if evaluations::custom(r) {
            ensure!(evaluations::authorized_device(p, r, agent), "forbidden");
            return Ok(());
        }
        let agents = r["agents"].as_array().context("invalid_run")?;
        let a = agents
            .iter()
            .find(|a| a["id"] == agent)
            .context("agent_not_found")?;
        ensure!(
            p.operator
                || (r["scene_sha256"].is_string() && p.scopes["scene_snapshots"] == true)
                || p.scopes["roles"]
                    .as_array()
                    .is_some_and(|roles| roles.contains(&a["role"])),
            "forbidden"
        );
        Ok(())
    }
    async fn credential(&self, id: &str, agent: Option<&str>) -> Result<String> {
        // An authored device may itself be named "coordinator".
        let key = match agent {
            Some("coordinator") => "@agent:coordinator",
            _ => agent.unwrap_or("coordinator"),
        };
        let r = self.store.run(id)?;
        if let Some(t) = r["credentials"][key].as_str() {
            return Ok(t.into());
        }
        let path = agent
            .map(|a| format!("/agents/{a}/credentials"))
            .unwrap_or_else(|| "/coordinator/credentials".into());
        let field = if agent.is_some() {
            "agentToken"
        } else {
            "coordinatorToken"
        };
        let v = self
            .session_request(
                &r,
                "POST",
                &path,
                field_str(&r["session"], "admin_token")?,
                Some(json!({})),
            )
            .await?;
        let token = field_str(&v, field)?.to_string();
        self.store.edit(
            id,
            |r| {
                r["credentials"][key] = json!(token);
                Ok(())
            },
            "",
            Value::Null,
        )?;
        Ok(token)
    }
    async fn create(&self, p: &Principal, input: Value) -> Result<Value> {
        let snapshot = if input.get("scene_sha256").is_some() {
            Some(invitations::resolve_scene(self, p, &input)?)
        } else {
            None
        };
        self.create_run(p, input, None, None, None, snapshot).await
    }
    async fn create_run(
        &self,
        p: &Principal,
        input: Value,
        evaluation: Option<Value>,
        assessment: Option<(&Value, &Value)>,
        claim: Option<invitations::Claim>,
        snapshot: Option<Value>,
    ) -> Result<Value> {
        ensure!(!p.operator, "integration_token_required");
        let _creation = self.create_lock.lock().await;
        ensure!(
            (assessment.is_some() && evaluation.is_some() && p.scopes["coordinator"] == true)
                || (snapshot.is_some() && p.scopes["scene_snapshots"] == true)
                || p.scopes["scenes"]
                    .as_array()
                    .is_some_and(|a| a.contains(&input["scene_id"])),
            "scene_not_supported"
        );
        const DEFAULT_TICKS:u64 = 3000;
        let mut config = json!({"seed":42,"physics_mode":"kinematic","execution_mode":"agent","dispatch_mode":"external","max_ticks":DEFAULT_TICKS,"max_wall_seconds":1800,"idle_timeout_seconds":300,"speed":5});
        if let Some(c) = input["config"].as_object() {
            for (k, v) in c {
                config[k] = v.clone()
            }
        }
        if p.scopes["transport_demo"] == true {
            ensure!(config["experiment"]["id"] == TRANSPORT_EXPERIMENT["id"] && evaluation.is_none(), "forbidden");
        }
        let mut executor = "external_mcp";
        if let Some(experiment) = input["config"].get("experiment") {
            // v2 and published routes can only be supplied by a pinned evaluation trial.
            let multi = evaluation.is_some() && experiment["id"] == TRANSPORT_MULTI["id"];
            let preset = if multi { &*TRANSPORT_MULTI } else { &*TRANSPORT_EXPERIMENT };
            let valid_seed = if multi {
                preset["seeds"].as_array().is_some_and(|seeds| seeds.contains(&config["seed"]))
                    && experiment["controller"] == "external"
            } else { config["seed"] == preset["seed"] };
            ensure!(
                experiment["id"] == preset["id"]
                    && input["scene_id"] == preset["scene_id"]
                    && valid_seed
                    && config["physics_mode"] == preset["physics_mode"]
                    && config["execution_mode"] == "agent"
                    && input["objective"]["type"] == "scene_completed"
                    && input["config"]
                        .get("max_ticks")
                        .is_none_or(|v| *v == preset["max_ticks"]),
                "invalid_experiment_config"
            );
            config["max_ticks"] = preset["max_ticks"].clone();
            if experiment["controller"] == "nearest" {
                ensure!(
                    input["config"].get("dispatch_mode").is_none()
                        && input["config"].get("execution_mode").is_none(),
                    "invalid_experiment_config"
                );
                config["execution_mode"] = json!("auto");
                config["dispatch_mode"] = json!("rule");
                executor = "builtin_nearest";
            }
        }
        ensure!(
            config["max_wall_seconds"].as_u64() <= p.scopes["max_wall_seconds"].as_u64(),
            "budget_exhausted"
        );
        let mut objective = input["objective"].clone();
        let mut maze_state = None;
        let sc = if config.get("maze_mode").is_some() || config.get("maze_difficulty").is_some() {
            ensure!(config["maze_mode"] == "explore" && input["scene_id"] == maze::GARDEN
                && assessment.is_none() && evaluation.is_none() && snapshot.is_none()
                && config.get("experiment").is_none() && objective["type"] == "scene_completed"
                && config["physics_mode"] == "kinematic" && config["dispatch_mode"] == "external"
                && input["config"].get("execution_mode").is_none_or(|v| v == "primitive"),
                "invalid_maze_config");
            ensure!(p.scopes["coordinator"] == true && p.scopes["roles"].as_array()
                .is_some_and(|roles| roles.iter().any(|role| role == "rover")), "forbidden");
            config["execution_mode"] = json!("primitive");
            let level = maze::difficulty(config["maze_difficulty"].as_str())?;
            config["maze_difficulty"] = json!(level.id);
            if input["config"].get("max_ticks").is_none() && level.invitation_ticks > DEFAULT_TICKS {
                config["max_ticks"] = json!(level.invitation_ticks);
            }
            let (world, state) = level.generate(config["seed"].as_u64().context("invalid_maze_config")?)?;
            maze_state = Some(state);
            world
        } else if let Some((release, _)) = assessment {
            release["world"].clone()
        } else if let Some(world) = &snapshot {
            ensure!(world["id"] == input["scene_id"] && input["scene_sha256"].is_string()
                && config.get("experiment").is_none(), "invalid_task_scene");
            world.clone()
        } else {
            run_scene(field(&input, "scene_id")?, &config)?
        };
        if input["scene_id"] == maze::GARDEN {
            // Mirror the World policy even for older clients requesting agent execution.
            config["execution_mode"] = json!("primitive");
        }
        let tasks = sc["tasks"].as_array().context("invalid_task_scene")?;
        if assessment.is_none() && objective["type"] == "scene_completed" {
            ensure!(objective.get("task_ids").is_none(), "objective_unsupported");
            objective["task_ids"] = json!(tasks.iter().map(|t| t["id"].clone()).collect::<Vec<_>>())
        }
        if assessment.is_none() {
            let ids = objective["task_ids"]
                .as_array()
                .context("objective_unsupported")?;
            ensure!(
                !ids.is_empty() && ids.iter().all(|id| tasks.iter().any(|t| t["id"] == *id)),
                "objective_unsupported"
            );
        }
        let request = field(&input, "request_id")?;
        let signature = if evaluation.is_some() {
            hash(&json!({"input":input,"evaluation":evaluation}).to_string())
        } else if input["config"]["maze_difficulty"] == "easy" {
            // Older Console prompts omitted the implicit easy difficulty.
            // Re-copying that prompt must resume its original request.
            let mut legacy = input.clone();
            legacy["config"].as_object_mut().unwrap().remove("maze_difficulty");
            hash(&legacy.to_string())
        } else { hash(&input.to_string()) };
        let created_at = now();
        let deadline = created_at + config["max_wall_seconds"].as_u64().unwrap();
        let creation_expires_at = deadline.min(created_at + 30 * 60) * 1000;
        let mut run = json!({"run_id":Uuid::new_v4().to_string(),"owner_id":p.id,"owner_label":p.scopes["label"],"request_id":request,"executor_kind":executor,"require_maintenance_evidence":input["scene_id"] == PARK_SCENE,"scene_id":input["scene_id"],"objective_hash":hash(&objective.to_string()),"objective":objective,"config":config,"status":"starting","phase":"creating_world","control_epoch":1,"created_at":created_at,"last_active":created_at,"deadline":deadline,"event_cursor":0,"world_revision":0,"tick":0,"last_world_event":0,"creation_key":secret(),"creation_expires_at":creation_expires_at,"credentials":{},"archive_status":"pending"});
        run["creation_attempted"] = json!(false);
        if claim.is_some() {
            // Server policy, never a client-selected extension to the wall budget.
            run["startup_timeout_seconds"] = json!(600);
        }
        if let Some(state) = maze_state {
            run["scene"] = sc;
            run["maze_state"] = state;
        }
        if let Some(world) = snapshot {
            run["scene"] = world;
            run["scene_sha256"] = input["scene_sha256"].clone();
            if claim.is_none() {
                run["scene_prompt"] = input.clone();
            }
        }
        if let Some((release, case)) = assessment {
            evaluations::attach(&mut run, release, case)?;
            run["require_maintenance_evidence"] = json!(false);
        }
        if let Some(evaluation) = evaluation { run["evaluation"] = evaluation; }
        let (r, _) = self.store.create_guarded(
            run,
            &p.id,
            request,
            &signature,
            p.scopes["max_concurrency"].as_u64().unwrap_or(1),
            |tx| match claim {
                Some(claim) => claim.accept(tx),
                None => Ok(()),
            },
        )?;
        let id = field(&r, "run_id")?;
        let _guard = self.lock(id).lock_owned().await;
        let r = self.store.run(id)?;
        if r["status"] == "starting" {
            if let Err(error) = self.setup(id).await {
                let code = error.to_string();
                if code != "outcome_unknown" {
                    self.fail(id, &code)?;
                }
                return Err(error);
            }
        } else if evaluations::custom(&r) && r["phase"] == "reconciling" {
            // A replacement Worker may not have the previous request in
            // memory. Only replay its own pending, signed ledger entry.
            let receipt = &r["pending_command"];
            let tool = field(receipt, "tool")?;
            let request = field(receipt, "request_id")?;
            let cmd = self
                .store
                .command(id, tool, request)?
                .context("evaluation_receipt_missing")?;
            ensure!(
                cmd["actor_id"] == p.id
                    && cmd["input"]["run_id"] == id
                    && matches!(
                        tool,
                        "box_assign_task" | "box_submit_action" | "box_advance"
                    ),
                "evaluation_receipt_missing"
            );
            self.command(p, tool, &cmd["input"]).await?;
        }
        Ok(self.summary(&self.store.run(id)?))
    }
    async fn setup(&self, id: &str) -> Result<()> {
        let r = self.store.run(id)?;
        if r["session"].is_null() {
            let c = &r["config"];
            let mut creation = json!({"creationKey":r["creation_key"],"sceneId":r["scene_id"],"seed":c["seed"],"physicsMode":c["physics_mode"],"executionMode":c["execution_mode"],"dispatchMode":c["dispatch_mode"]});
            if r["scene"].is_object() {
                creation.as_object_mut().unwrap().remove("sceneId");
                creation["scene"] = r["scene"].clone();
            }
            if let Some(experiment) = c.get("experiment") {
                creation["experimentId"] = experiment["id"].clone();
                if c.get("transport_route").is_some() {
                    creation["scene"] = run_scene(field(&r, "scene_id")?, c)?;
                }
            }
            // Rows written by older Controls must retry with their original payload.
            if let Some(expires_at) = r["creation_expires_at"].as_u64() {
                creation["creationExpiresAt"] = json!(expires_at);
            }
            // Persist intent before sending. Missing markers (legacy rows) are
            // conservatively replay-only: loss of a receipt cannot restart a run.
            creation["creationReplayOnly"] = json!(r["creation_attempted"] != false);
            self.store.edit(id, |r| { r["creation_attempted"] = json!(true); Ok(()) },
                "run.creation_attempted", json!({}))?;
            let v = self
                .world("POST", "/sessions", None, Some(creation))
                .await?;
            self.store.edit(
                id,
                |r| {
                    r["session"] = json!({"id":v["sessionId"],"admin_token":v["adminToken"]});
                    r["agents"] = json!(v["world"]["agents"]
                        .as_array()
                        .context("invalid_world_response")?
                        .iter()
                        .map(|a| json!({"id":a["id"],"role":a["role"]}))
                        .collect::<Vec<_>>());
                    r["recording_context"] = v["recordingContext"].clone();
                    Ok(())
                },
                "run.session_created",
                json!({}),
            )?;
        }
        let r = self.store.run(id)?;
        if r["session"]["observer_token"].is_null() {
            let v = self
                .session_request(
                    &r,
                    "POST",
                    "/observer/credentials",
                    field(&r["session"], "admin_token")?,
                    Some(json!({})),
                )
                .await?;
            self.store.edit(
                id,
                |r| {
                    r["session"]["observer_token"] = v["observerToken"].clone();
                    Ok(())
                },
                "",
                Value::Null,
            )?;
        }
        self.store.edit(
            id,
            |r| {
                if r["status"] == "starting" {
                    if evaluations::custom(r) {
                        let start = evaluations::now_ms();
                        r["assessment"]["started_at_ms"] = json!(start);
                        let end =
                            start + 1000 * r["config"]["max_wall_seconds"].as_u64().unwrap_or(0);
                        r["assessment"]["deadline_ms"] = json!(end);
                        r["deadline"] = json!(end.div_ceil(1000));
                    }
                    r["status"] = json!("running");
                    r["phase"] = json!("waiting_for_agent")
                }
                Ok(())
            },
            "run.started",
            json!({}),
        )?;
        let r = self.store.run(id)?;
        let snapshot = self.snapshot(&r).await?;
        if evaluations::custom(&r) {
            evaluations::sync(self, &r, &snapshot, None).await?;
        } else {
            self.record_snapshot(id, &snapshot)?;
        }
        Ok(())
    }

    fn interrupt(&self, p: &Principal, name: &str, input: &Value) -> Result<Value> {
        let id = field(input, "run_id")?;
        self.authorized(p, id)?;
        self.store.control_command(
            id,
            ControlCommand {
                tool: name,
                request: field(input, "request_id")?,
                signature: &hash(&input.to_string()),
                actor: &p.id,
            },
            |r| {
                ensure!(
                    r["control_epoch"] == input["control_epoch"],
                    "control_epoch_conflict"
                );
                if !terminal(r) && r["status"] != "stopping" {
                    r["control_epoch"] = json!(r["control_epoch"].as_u64().unwrap() + 1);
                    if name == "box_cancel_run" {
                        if evaluations::custom(r) {
                            let reason = if p.operator {
                                "operator_cancelled"
                            } else {
                                "candidate_abandoned"
                            };
                            evaluations::finish(r, "cancelled", reason)?;
                            r["reason"] = json!(reason);
                        }
                        r["status"] = json!("stopping");
                        r["outcome"] = json!(if evaluations::custom(r) && !p.operator {
                            "failed"
                        } else {
                            "cancelled"
                        });
                        r["phase"] = json!("archiving");
                        maze::finish(r)?;
                    } else {
                        r["phase"] = json!("paused");
                    }
                }
                Ok(())
            },
            |r| self.summary(r),
        )
    }
    async fn command(&self, p: &Principal, name: &str, input: &Value) -> Result<Value> {
        self.issue_command(p, name, input, false).await
    }
    async fn issue_command(&self, p: &Principal, name: &str, input: &Value, automatic: bool) -> Result<Value> {
        let id = field(input, "run_id")?;
        let request = if matches!(name, "box_submit_action" | "box_step") {
            field(&input["action"], "requestId")?
        } else {
            field(input, "request_id")?
        };
        let sig = hash(&input.to_string());
        let saved = self.store.command(id, name, request)?;
        let replaying = saved.is_some();
        let mut cmd = saved.unwrap_or_else(||json!({"signature":sig,"status":"pending","command_id":Uuid::new_v4().to_string(),"input":input,"started_at":now(),"steps":0}));
        if cmd.get("submitted_ms").is_none() {
            cmd["submitted_ms"] = json!(evaluations::now_ms());
        }
        cmd["actor_id"] = json!(p.id);
        cmd["call_id"] = json!(Uuid::new_v4().to_string());
        let r = self.authorized(p, id)?;
        if r["executor_kind"] == "builtin_nearest"
            && matches!(
                name,
                "box_assign_task" | "box_submit_action" | "box_execute_equipment" | "box_cancel_action"
            )
        {
            bail!("experiment_controller_locked");
        }
        let mut event = json!({"tool":name,"request_id":request,"command_id":cmd["command_id"],"call_id":cmd["call_id"],"actor_id":p.id});
        if automatic {
            event["automatic"] = json!(true);
            cmd["recovery_attempts"] = json!(cmd["recovery_attempts"].as_u64().unwrap_or(0) + 1);
            cmd["last_recovery"] = json!(now());
        }
        if let Some(agent) = input["agent_id"].as_str() {
            event["agent_id"] = json!(agent);
        }
        if let Some(task) = input["task_id"]
            .as_str()
            .or_else(|| input["action"]["taskId"].as_str())
        {
            event["task_id"] = json!(task);
        }
        if let Some(action) = input["action"]["type"].as_str() {
            event["action_type"] = json!(action);
            if r["scene_id"] == maze::GARDEN && action == "move" {
                event["direction"] = input["action"]["direction"].clone();
            }
        }
        let record = r["event_cursor"].as_u64().unwrap_or(0) < MAX_RUN_EVENTS;
        let check = || -> Result<Option<Value>> {
            ensure!(cmd["signature"] == sig, "request_id_conflict");
            if cmd["status"] == "completed" {
                return Ok(Some(cmd["result"].clone()));
            }
            if cmd["status"] == "failed" {
                bail!("{}", cmd["error"].as_str().unwrap_or("command_failed"))
            }
            ensure!(
                now() < r["deadline"].as_u64().unwrap_or(0),
                "budget_exhausted"
            );
            ensure!(
                name == "box_resume_run"
                    || self
                        .store
                        .pending(id)?
                        .iter()
                        .all(|c| c["tool"] == name && c["request_id"] == request),
                "run_reconciling"
            );
            ensure!(record, "run_event_limit");
            if name == "box_resume_run" {
                ensure!(
                    r["status"] == "running"
                        && r["phase"] == "paused"
                        && r["control_epoch"] == input["control_epoch"],
                    "run_not_writable"
                )
            } else if !(r["phase"] == "reconciling"
                && r["pending_command"]["tool"] == name
                && r["pending_command"]["request_id"] == request
                && cmd["status"] == "pending")
            {
                self.writable(&r, input)?
            }
            if evaluations::custom(&r) {
                evaluations::check_command(p, &r, name, input, &cmd)?;
            }
            if name == "box_step" {
                ensure!(maze::enabled(&r), "maze_tool_not_allowed");
                if !replaying {
                    ensure!(input["expected_revision"] == r["world_revision"], "revision_conflict");
                    ensure!(self.store.command(id, "box_submit_action", request)?.is_none(), "request_id_conflict");
                }
            } else if name == "box_submit_action" && maze::enabled(&r) && !replaying {
                ensure!(self.store.command(id, "box_step", request)?.is_none(), "request_id_conflict");
            }
            if maze::enabled(&r) && !replaying {
                maze::check_command(&r, name, input)?;
            } else if r["scene_id"] == maze::GARDEN && name == "box_submit_action" {
                let action = &input["action"];
                ensure!(action["type"] != "execute_task" &&
                    (action["type"] != "move" || (action["direction"].is_object() && action.get("target").is_none())),
                    "maze_direction_required");
            }
            Ok(None)
        };
        match check() {
            Ok(Some(cached)) => {
                if record {
                    event["outcome"] = json!("cached");
                    if let Err(error) = self.store.edit(id, |_| Ok(()), "tool.completed", event) {
                        tracing::warn!(run_id = id, tool = name, %error, "could not record cached tool result");
                    }
                }
                return Ok(cached);
            }
            Err(error) => {
                if record {
                    event["code"] = json!(error.to_string());
                    if let Err(write_error) = self.store.edit(id, |_| Ok(()), "tool.failed", event) {
                        tracing::warn!(run_id = id, tool = name, %write_error, "could not record rejected tool call");
                    }
                }
                return Err(error);
            }
            Ok(None) => {}
        }
        self.store
            .write_command(id, name, request, &cmd, "tool.started", event.clone())?;
        let started = std::time::Instant::now();
        let result = self.execute(p, name, input, &mut cmd).await;
        event["elapsed_ms"] = json!(started.elapsed().as_millis() as u64);
        match result {
            Ok(v) => {
                cmd["status"] = json!("completed");
                cmd["result"] = v.clone();
                event["elapsed_seconds"] =
                    json!(now().saturating_sub(cmd["started_at"].as_u64().unwrap_or(now())));
                event["outcome"] = json!("accepted");
                if let Some(status) = v["action"]["status"]
                    .as_str()
                    .or_else(|| v["decision"]["status"].as_str())
                {
                    event["world_status"] = json!(status);
                }
                self.store
                    .write_command(id, name, request, &cmd, "tool.completed", event)?;
                Ok(v)
            }
            Err(e) => {
                let code = e.to_string();
                // A failed resume only reads World; it has no ambiguous World mutation.
                let uncertain = code == "outcome_unknown" && name != "box_resume_run";
                cmd["status"] = json!(if uncertain { "pending" } else { "failed" });
                cmd["error"] = json!(code);
                event["code"] = json!(code);
                event["retryable"] = json!(uncertain);
                self.store
                    .write_command(id, name, request, &cmd, "tool.failed", event)?;
                if uncertain {
                    self.store.edit(
                        id,
                        |r| {
                            if r["status"] == "running" {
                                if r["phase"] != "paused" {
                                    r["phase"] = json!("reconciling");
                                }
                                r["pending_command"] = json!({"tool":name,"request_id":request})
                            }
                            Ok(())
                        },
                        "run.reconciling",
                        json!({}),
                    )?;
                }
                if [
                    "world_session_lost",
                    "world_step_failed",
                    "journal_write_failed",
                    "action_limit",
                ]
                .contains(&code.as_str())
                {
                    self.fail(id, &code)?;
                }
                Err(e)
            }
        }
    }
    async fn execute(
        &self,
        p: &Principal,
        name: &str,
        input: &Value,
        cmd: &mut Value,
    ) -> Result<Value> {
        let id = field(input, "run_id")?;
        let r = self.store.run(id)?;
        if r["phase"] == "reconciling" {
            ensure!(
                r["pending_command"]["tool"] == name
                    && r["pending_command"]["request_id"]
                        == input["request_id"]
                            .as_str()
                            .map(json_string)
                            .unwrap_or_else(|| input["action"]["requestId"].clone()),
                "run_reconciling"
            )
        }
        match name {
            "box_record_note" => Ok(json!({"recorded":true})),
            "box_resume_run" => {
                self.snapshot(&r).await?;
                let pending = self
                    .store
                    .pending(id)?
                    .into_iter()
                    .find(|c| c["tool"] != "box_resume_run");
                self.store.control_command(
                    id,
                    ControlCommand {
                        tool: name,
                        request: field(input, "request_id")?,
                        signature: &hash(&input.to_string()),
                        actor: &p.id,
                    },
                    |r| {
                        ensure!(
                            r["status"] == "running"
                                && r["phase"] == "paused"
                                && r["control_epoch"] == input["control_epoch"],
                            "run_not_writable"
                        );
                        ensure!(now() < r["deadline"].as_u64().unwrap(), "budget_exhausted");
                        if let Some(pending) = pending {
                            r["phase"] = json!("reconciling");
                            r["pending_command"] =
                                json!({"tool":pending["tool"],"request_id":pending["request_id"]});
                        } else {
                            r["phase"] = json!("waiting_for_agent");
                        }
                        r["last_active"] = json!(now());
                        r["control_epoch"] = json!(r["control_epoch"].as_u64().unwrap() + 1);
                        Ok(())
                    },
                    |r| self.summary(r),
                )
            }
            "box_assign_task" => {
                ensure!(p.operator || p.scopes["coordinator"] == true, "forbidden");
                let a = field(input, "agent_id")?;
                self.check_agent(p, &r, a)?;
                let token = self.credential(id, None).await?;
                let v=self.session_request(&r,"POST","/coordinator/decisions",&token,Some(json!({"requestId":input["request_id"],"expectedRevision":input["expected_revision"],"taskId":input["task_id"],"agentId":a,"observedTick":r["tick"]}))).await?;
                let s = self.progress_snapshot(&r).await?;
                if evaluations::custom(&r) {
                    let accepted = v["decision"]["status"] == "accepted";
                    let receipt = accepted.then_some(evaluations::Receipt::Assign {
                        task: field(input, "task_id")?,
                        agent: a,
                        request: field(input, "request_id")?,
                        submitted_ms: cmd["submitted_ms"].as_u64().unwrap_or(0),
                    });
                    evaluations::sync(self, &r, &s, receipt).await?;
                    ensure!(accepted, "decision_rejected");
                    return Ok(
                        json!({"run_id":id,"world_revision":s["revision"],"decision":evaluations::assignment_receipt(&v["decision"])}),
                    );
                } else {
                    self.record_snapshot(id, &s)?;
                }
                ensure!(
                    !matches!(
                        v["decision"]["status"].as_str(),
                        Some("rejected" | "failed")
                    ),
                    "decision_rejected"
                );
                Ok(json!({"run_id":id,"world_revision":s["revision"],"decision":v["decision"]}))
            }
            "box_step" if cmd["submitted_action"].is_object() => {
                self.step_after_submit(p, input, cmd, None).await
            }
            "box_submit_action" | "box_step" | "box_execute_equipment" | "box_cancel_action" => {
                let a = field(input, "agent_id")?;
                self.check_agent(p, &r, a)?;
                let token = self.credential(id, Some(a)).await?;
                let (path, body) = if matches!(name, "box_submit_action" | "box_step") {
                    (format!("/agents/{a}/actions"), input["action"].clone())
                } else if name == "box_execute_equipment" {
                    let mut params = json!({"stage": input["stage"]});
                    if let Some(operation) = input.get("work_operation") {
                        params["workOperation"] = operation.clone();
                    }
                    (format!("/agents/{a}/equipment-commands"), json!({
                        "objectId": input["object_id"], "operation": "execute",
                        "params": params, "assignmentId": input["assignment_id"],
                        "requestId": input["request_id"], "targetTick": input["target_tick"], "expiresTick": input["expires_tick"]
                    }))
                } else {
                    (
                        format!("/agents/{a}/actions/cancel"),
                        json!({"requestId":input["action_request_id"]}),
                    )
                };
                let v = self
                    .session_request(&r, "POST", &path, &token, Some(body))
                    .await?;
                let s = self.progress_snapshot(&r).await?;
                if evaluations::custom(&r) {
                    let accepted =
                        matches!(v["action"]["status"].as_str(), Some("pending" | "accepted"));
                    let receipt = accepted.then_some(evaluations::Receipt::Action {
                        task: field(&input["action"], "taskId")?,
                        agent: a,
                        request: field(&input["action"], "requestId")?,
                    });
                    evaluations::sync(self, &r, &s, receipt).await?;
                    ensure!(accepted, "action_rejected");
                    return Ok(
                        json!({"run_id":id,"world_revision":s["revision"],"action":evaluations::action_receipt(&v["action"])}),
                    );
                } else {
                    self.record_snapshot(id, &s)?;
                }
                if name == "box_step" {
                    ensure!(matches!(v["action"]["status"].as_str(), Some("pending" | "accepted")), "action_rejected");
                    cmd["submitted_action"] = v["action"].clone();
                    cmd["submitted_revision"] = s["revision"].clone();
                    return self.step_after_submit(p, input, cmd, Some(s)).await;
                }
                let mut result =
                    json!({"run_id":id,"world_revision":s["revision"],"action":v["action"]});
                if name == "box_execute_equipment" {
                    result["command"] = v["command"].clone();
                }
                Ok(result)
            }
            "box_advance" => self.advance(p, input, cmd, None).await,
            _ => bail!("unknown_tool"),
        }
    }
    // The combined tool owns one durable command. Its action and every World
    // step keep their original identities even across a lost response/restart.
    async fn step_after_submit(&self, p: &Principal, input: &Value, cmd: &mut Value, snapshot: Option<Value>) -> Result<Value> {
        let advance = json!({
            "run_id":input["run_id"], "control_epoch":input["control_epoch"],
            "request_id":input["action"]["requestId"], "expected_revision":cmd["submitted_revision"],
            "max_ticks":4, "until":["action_finished","failure"]
        });
        self.advance(p, &advance, cmd, snapshot).await
    }
    async fn advance(&self, p: &Principal, input: &Value, cmd: &mut Value, submitted: Option<Value>) -> Result<Value> {
        let combined = cmd["submitted_action"].is_object();
        let tool = if combined { "box_step" } else { "box_advance" };
        let id = field(input, "run_id")?;
        let request = field(input, "request_id")?;
        let r = self.store.run(id)?;
        // The combined path has just read World after submitting the action.
        // Retries still read current state and verify the original receipt.
        let mut snapshot = match submitted {
            Some(snapshot) => snapshot,
            None => self.progress_snapshot(&r).await?,
        };
        if cmd["next_revision"].is_null() {
            ensure!(
                snapshot["revision"] == input["expected_revision"],
                "revision_conflict"
            );
            cmd["next_revision"] = snapshot["revision"].clone();
            cmd["start_tick"] = snapshot["world"]["tick"].clone();
        }
        // A cancelled caller may already have persisted a partial result.
        // Return that prefix instead of crossing a stop event on retry.
        let mut reconciled = cmd["steps"].as_u64().unwrap_or(0) > 0;
        if snapshot["revision"] != cmd["next_revision"] {
            let step_id = hash(&format!("{}:{}", cmd["command_id"], cmd["steps"]));
            let receipt = self
                .session_request(
                    &r,
                    "GET",
                    &format!("/step-receipts/{step_id}"),
                    field(&r["session"], "admin_token")?,
                    None,
                )
                .await?;
            ensure!(
                receipt["expectedRevision"] == cmd["next_revision"]
                    && receipt["revision"] == snapshot["revision"],
                "revision_conflict"
            );
            cmd["steps"] =
                json!(cmd["steps"].as_u64().unwrap() + receipt["executed"].as_u64().unwrap_or(0));
            cmd["next_revision"] = receipt["revision"].clone();
            reconciled = true;
        }
        // The durable intent precedes the first World mutation. Each
        // confirmed step carries the expected revision for the next one.
        self.store.edit_event(id, "run.advancing", Some(StepCheckpoint { tool, request, command:cmd }), |r| {
            if r["status"] == "running" && r["phase"] != "paused" {
                r["phase"] = json!("advancing")
            }
            Ok(json!({"tool":tool,"call_id":cmd["call_id"],"max_ticks":input["max_ticks"],"start_tick":cmd["start_tick"]}))
        })?;
        let start = std::time::Instant::now();
        let mut stop = "max_ticks";
        // A garden snapshot at the same revision was just recorded by the
        // previous tool. A pending retry may have moved World since that write.
        let already_finished = if maze::enabled(&r) && !reconciled
            && r["world_revision"] == snapshot["revision"] && snapshot["world"]["done"] != true
            && snapshot["world"]["failed"] != true && snapshot.get("sessionError").is_none() {
            false
        } else {
            self.evaluate(id, &snapshot, evaluations::custom(&r)).await?
        };
        if already_finished {
            stop = "terminal";
        } else if evaluations::custom(&r) {
            if let Some(reason) = evaluations::blocker(self, id)? {
                stop = reason;
            } else if reconciled {
                stop = "reconciled";
            }
        } else if reconciled {
            stop = "reconciled";
        }
        while !already_finished
            && !reconciled
            && stop == "max_ticks"
            && cmd["steps"].as_u64().unwrap() < input["max_ticks"].as_u64().unwrap()
        {
            let r = self.store.run(id)?;
            if r["status"] != "running"
                || r["phase"] == "paused"
                || r["control_epoch"] != input["control_epoch"]
            {
                stop = "interrupted";
                break;
            }
            // Re-check credential revocation during a long call.
            ensure!(
                p.operator
                    || invitations::owns_run(p, &r)
                    || self
                        .store
                        .integrations()?
                        .iter()
                        .any(|(_, i)| i["id"] == p.id
                            && i["revoked"] != true
                            && i["expires_at"].as_u64().unwrap_or(0) > now()),
                "unauthorized"
            );
            if let Some(reason) = evaluations::deadline_reason(&r) {
                self.stop(id, "timeout", reason)?;
                stop = "budget_exhausted";
                break;
            }
            if now() >= r["deadline"].as_u64().unwrap()
                || snapshot["world"]["tick"].as_u64().unwrap()
                    >= r["config"]["max_ticks"].as_u64().unwrap()
            {
                self.stop(id, "timeout", "budget_exhausted")?;
                stop = "budget_exhausted";
                break;
            }
            if start.elapsed() >= Duration::from_secs(2) {
                stop = "wall_budget";
                break;
            }
            let step_id = hash(&format!("{}:{}", cmd["command_id"], cmd["steps"]));
            let before = snapshot["eventOffset"].as_u64().unwrap_or(0)
                + snapshot["world"]["events"].as_array().map_or(0, Vec::len) as u64;
            let mut body = json!({"count":1,"requestId":step_id,"expectedRevision":cmd["next_revision"]});
            if Self::use_progress_view(&r) {
                body["progressEventsAfter"] = before.into();
            }
            snapshot = self.session_request(&r, "POST", "/step",
                field(&r["session"], "admin_token")?, Some(body)).await?;
            cmd["steps"] =
                json!(cmd["steps"].as_u64().unwrap() + snapshot["executed"].as_u64().unwrap_or(0));
            cmd["next_revision"] = snapshot["revision"].clone();
            let finished = if evaluations::custom(&r) {
                self.store.write_command(id, tool, request, cmd, "", Value::Null)?;
                self.evaluate(id, &snapshot, true).await?
            } else {
                let updated = self.record_progress(id, &snapshot,
                    Some(StepCheckpoint { tool, request, command:cmd }))?;
                self.check_objective(id, &snapshot, &updated)?
            };
            if finished {
                stop = "terminal";
                break;
            }
            if evaluations::custom(&r) {
                if let Some(reason) = evaluations::blocker(self, id)? {
                    stop = reason;
                    break;
                }
            }
            let selected = input["until"]
                .as_array()
                .cloned()
                .unwrap_or_else(|| vec![json!("task_finished"), json!("failure")]);
            let events = snapshot["world"]["events"]
                .as_array()
                .context("invalid_world_response")?;
            let offset = snapshot["eventOffset"].as_u64().unwrap_or(0);
            ensure!(offset <= before, "invalid_world_response");
            if events.iter().skip((before - offset) as usize).any(|e| {
                let kind = e["kind"].as_str().unwrap_or("");
                selected.iter().any(|s| match s.as_str() {
                    Some("task_finished") => kind == "task_completed",
                    Some("action_finished") => {
                        e["actionStatus"] == "completed" || kind == "action_completed"
                    }
                    Some("failure") => e["type"] == "warning",
                    _ => false,
                })
            }) {
                stop = "event";
                break;
            }
            if snapshot["executed"] == 0 {
                stop = "terminal";
                break;
            }
            // Invitation tests advance on demand. Playback is paced separately
            // by the viewer. Regular integrations retain the configured speed.
            if !combined && !invitations::owns_run(p, &r)
                && cmd["steps"].as_u64() < input["max_ticks"].as_u64() {
                tokio::time::sleep(Duration::from_millis(
                    50 / r["config"]["speed"].as_u64().unwrap_or(5),
                )).await;
            }
        }
        let latest = self.store.run(id)?;
        if latest["status"] == "running"
            && snapshot["world"]["tick"].as_u64().unwrap_or(0)
                >= latest["config"]["max_ticks"].as_u64().unwrap()
        {
            self.stop(id, "timeout", "tick_budget_exhausted")?;
            stop = "budget_exhausted";
        }
        let latest = self.store.edit(
            id,
            |r| {
                if r["status"] == "running" && r["phase"] == "advancing" {
                    r["phase"] = json!("waiting_for_agent");
                    r.as_object_mut().unwrap().remove("pending_command");
                }
                Ok(())
            },
            "run.advance_finished",
            json!({"tool":tool,"call_id":cmd["call_id"],"stop_reason":stop,"steps":cmd["steps"],"max_ticks":input["max_ticks"]}),
        )?;
        let mut result = json!({"run":self.summary(&latest),"world_revision":snapshot["revision"],
            "start_tick":cmd["start_tick"],"end_tick":snapshot["world"]["tick"],"executed":cmd["steps"],"stop_reason":stop});
        if combined {
            result["action"] = cmd["submitted_action"].clone();
            result["observation"] = latest["maze_state"]["observation"].clone();
        }
        Ok(result)
    }
    fn stop(&self, id: &str, outcome: &str, reason: &str) -> Result<()> {
        self.store.edit(
            id,
            |r| {
                if !terminal(r) && r["status"] != "stopping" {
                    evaluations::finish(r, outcome, reason)?;
                    maze::finish(r)?;
                    r["status"] = json!("stopping");
                    r["phase"] = json!("archiving");
                    r["outcome"] = json!(outcome);
                    r["reason"] = json!(reason);
                    r["control_epoch"] = json!(r["control_epoch"].as_u64().unwrap() + 1);
                }
                Ok(())
            },
            "run.stopping",
            json!({"reason":reason}),
        )?;
        Ok(())
    }
    fn fail(&self, id: &str, reason: &str) -> Result<()> {
        self.stop(id, "failed", reason)
    }
    async fn archive(&self, id: &str, run: &Value) -> Result<(String, Value)> {
        let snapshot = self.snapshot(run).await?;
        let through = snapshot["revision"]
            .as_i64()
            .context("invalid_world_history")?;
        let world = &snapshot["world"];
        let mut report = json!({
            "format":"3dbox-prototype-v1", "source":"server", "recordingContext":run["recording_context"],
            "config":{"seed":run["config"]["seed"],"policy":world["policy"],"sceneId":run["scene_id"],"scene":if run["scene"].is_object() {run["scene"].clone()} else {run_scene(field(run, "scene_id")?, &run["config"])?}},
            "metrics":snapshot["metrics"], "events":world["events"],
            "coverage":{"start":"partial", "end":if world["done"] == true {"finished"} else {"unfinished"},"revisionRange":[through,through]},
            "frames":[]
        });
        if let Some(contention) = snapshot.get("maintenanceContention") {
            report["maintenance_contention"] = contention.clone();
        }
        if let Some(order) = snapshot.get("maintenanceOrder") {
            report["maintenance_order"] = order.clone();
        }
        if maze::enabled(run) {
            report["config"]["maze_mode"] = json!("explore");
            report["config"]["maze_difficulty"] = json!(maze::run_level(run)?.id);
            report["maze_score"] = run["maze_score"].clone();
        }
        if let Some(experiment) = run["config"].get("experiment") {
            report["config"]["experiment"] = experiment.clone();
            report["experiment_score"] = transport_score(&snapshot, experiment)?;
        }
        let result_fields = ["maintenance_order", "maintenance_contention", "experiment_score"];
        if result_fields.iter().any(|key| report[*key] != run[*key]) {
            self.store.edit(
                id,
                |r| {
                    for key in result_fields {
                        if let Some(value) = report.get(key) {
                            r[key] = value.clone();
                        }
                    }
                    Ok(())
                },
                "",
                Value::Null,
            )?;
        }
        // Reserve space for the final coverage/source/fallback metadata too.
        let byte_limit = MAX_ARCHIVE_BYTES.saturating_sub(serde_json::to_vec(&report)?.len() + 512);
        let frame_limit = if maze::enabled(run) { GARDEN_ARCHIVE_FRAMES } else { MAX_ARCHIVE_FRAMES };
        let persisted = snapshot["journal"]["snapshots"] == true
            && snapshot["journal"]["healthy"] == true
            && through < frame_limit as i64;
        let mut archive_source = if persisted { "journal" } else { "history" };
        let mut fallback_reason = if through >= frame_limit as i64 {
            Some("frame_limit".to_string())
        } else if !persisted {
            Some("journal_unavailable".to_string())
        } else { None };
        let frames = match self
            .archive_frames(run, through, persisted, byte_limit)
            .await
        {
            Err(error) if persisted => {
                tracing::warn!(run_id = id, %error, "Full replay unavailable; using retained history");
                archive_source = "history";
                fallback_reason = Some(if error.to_string() == "archive_too_large" {
                    "byte_limit".to_string()
                } else { "full_replay_unavailable".to_string() });
                self.archive_frames(run, through, false, byte_limit).await?
            }
            result => result?,
        };
        let first = frames.first;
        if first == 0 {
            report["coverage"]["start"] = json!("complete");
        }
        report["coverage"]["revisionRange"][0] = json!(first);
        report["coverage"]["source"] = json!(archive_source);
        report["coverage"]["fallbackReason"] = json!(fallback_reason);
        report["historyTruncated"] = json!(first > 0);
        let path = self.data_dir.join(format!("task-{id}.json"));
        tokio::task::spawn_blocking(move || {
            let digest = crate::artifact::write_report(&path, |out| frames.encode(&report, out))?;
            Ok((digest, frames.start))
        })
        .await?
    }
    async fn finalize(&self, id: &str) -> Result<()> {
        let r = self.store.run(id)?;
        if r["status"] != "stopping" {
            return Ok(());
        }
        for pending in self.store.pending(id)? {
            let mut command = pending["command"].clone();
            command["status"] = json!("failed");
            command["error"] = json!("run_ended_before_confirmation");
            self.store.write_command(
                id,
                field(&pending, "tool")?,
                field(&pending, "request_id")?,
                &command,
                "tool.failed",
                json!({"code":"run_ended_before_confirmation","request_id":pending["request_id"]}),
            )?;
        }
        if r["session"]["id"].is_string() {
            if r["archive_status"] == "pending" {
                let archive = self.archive(id, &r).await;
                self.store.edit(
                    id,
                    |r| {
                        match archive {
                            Ok((digest, start)) => {
                                r["archive_start"] = start;
                                r["archive_status"] = json!("ready");
                                r["artifact_sha256"] = json!(digest)
                            }
                            Err(e) => {
                                r["archive_status"] = json!("failed");
                                r["archive_error"] = json!(e.to_string());
                            }
                        }
                        Ok(())
                    },
                    "run.archived",
                    json!({}),
                )?;
            }
            // Only delete after the artifact has been attempted; retry closure if unavailable.
            self.session_request(&r, "DELETE", "", field(&r["session"], "admin_token")?, None)
                .await
                .or_else(|e| {
                    if e.to_string() == "world_session_lost" {
                        Ok(Value::Null)
                    } else {
                        Err(e)
                    }
                })?;
        }
        let finished = self.store.edit(
            id,
            |r| {
                r["status"] = r["outcome"].clone();
                r["phase"] = json!("finished");
                if r["archive_status"] == "pending" {
                    r["archive_status"] = json!("unavailable");
                }
                r["finished_at"] = json!(now());
                r.as_object_mut().unwrap().remove("session");
                r["credentials"] = json!({});
                Ok(())
            },
            "run.finished",
            json!({}),
        )?;
        tracing::info!(run_id=id, status=finished["status"].as_str(), tick=finished["tick"].as_u64(),
            archive=finished["archive_status"].as_str(),
            reason=finished["reason"].as_str().or_else(|| finished["result"]["reason"].as_str()), "agent run finished");
        Ok(())
    }
    pub async fn recover(&self) -> Result<()> {
        evaluations::recover_calibrations(self)?;
        for r in self.store.active_runs()? {
            if !evaluations::compatible(&r)
                && matches!(r["status"].as_str(), Some("starting" | "running"))
            {
                self.fail(field(&r, "run_id")?, "evaluation_version_unavailable")?;
                continue;
            }
            if r["status"] == "starting" {
                let id = field(&r, "run_id")?;
                if let Err(error) = self.setup(id).await {
                    let code = error.to_string();
                    if code != "outcome_unknown" {
                        self.fail(id, &code)?;
                    }
                }
                continue;
            }
            if r["status"] != "running" {
                continue;
            }
            let id = field(&r, "run_id")?;
            match self.snapshot(&r).await {
                Ok(snapshot) => {
                    if !evaluations::custom(&r) {
                        self.record_snapshot(id, &snapshot)?;
                    }
                    let pending = self.store.pending(id)?;
                    if let Some(c) = pending.first() {
                        self.store.edit(
                            id,
                            |r| {
                                if r["phase"] != "paused" {
                                    r["phase"] = json!("reconciling");
                                    r["pending_command"] =
                                        json!({"tool":c["tool"],"request_id":c["request_id"]});
                                }
                                Ok(())
                            },
                            "run.recovered",
                            json!({"pending":true}),
                        )?;
                    } else {
                        self.evaluate(id, &snapshot, evaluations::custom(&r))
                            .await?;
                    }
                }
                Err(e) if e.to_string() == "world_session_lost" => {
                    self.fail(id, "world_session_lost")?
                }
                Err(_) => {
                    let pending = self.store.pending(id)?;
                    self.store.edit(
                        id,
                        |r| {
                            // World being unavailable cannot undo an operator's pause.
                            if r["phase"] == "paused" {
                                return Ok(());
                            }
                            if let Some(command) = pending.first() {
                                r["phase"] = json!("reconciling");
                                r["pending_command"] = json!({"tool":command["tool"],"request_id":command["request_id"]});
                            } else {
                                r["phase"] = json!("paused");
                                r["control_epoch"] = json!(r["control_epoch"].as_u64().unwrap() + 1);
                            }
                            Ok(())
                        },
                        "run.recovery_unavailable",
                        json!({}),
                    )?;
                }
            }
        }
        Ok(())
    }
    pub fn start_sweeper(&self) {
        let svc = self.clone();
        tokio::spawn(async move {
            let mut last_probe = BTreeMap::<String, u64>::new();
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let Ok(runs) = svc.store.active_runs() else {
                    continue;
                };
                last_probe.retain(|id, _| runs.iter().any(|r| r["run_id"] == id.as_str()));
                svc.locks
                    .lock()
                    .unwrap()
                    .retain(|_, lock| Arc::strong_count(lock) > 1);
                let window = now();
                svc.rate_windows
                    .lock()
                    .unwrap()
                    .retain(|_, (second, _)| *second >= window);
                for r in runs {
                    let Some(id) = r["run_id"].as_str() else {
                        continue;
                    };
                    let Ok(_guard) = svc.lock(id).try_lock_owned() else {
                        continue;
                    };
                    let Ok(latest) = svc.store.run(id) else {
                        continue;
                    };
                    if terminal(&latest) {
                        continue;
                    }
                    if latest["status"] != "stopping" && !evaluations::custom(&latest) && now() >= latest["deadline"].as_u64().unwrap_or(0) {
                        let _ = svc.stop(id, "timeout", "wall_budget_exhausted");
                        continue;
                    } else if !evaluations::custom(&latest)
                        && latest["status"] == "running"
                        && latest["phase"] == "waiting_for_agent"
                        && now().saturating_sub(latest["last_active"].as_u64().unwrap_or(now()))
                            >= invitations::idle_timeout(&latest)
                    {
                        if invitations::is_trial(&latest) {
                            let _ = svc.stop(id, "timeout", "idle_timeout");
                            continue;
                        }
                        let _ = svc.store.edit(
                            id,
                            |r| {
                                r["phase"] = json!("paused");
                                r["control_epoch"] =
                                    json!(r["control_epoch"].as_u64().unwrap() + 1);
                                Ok(())
                            },
                            "run.idle_paused",
                            json!({}),
                        );
                        continue;
                    }
                    if evaluations::custom(&latest)
                        && !terminal(&latest)
                        && latest["status"] != "stopping"
                    {
                        let expired = evaluations::deadline_reason(&latest).or_else(|| {
                            (now() >= latest["deadline"].as_u64().unwrap_or(0))
                                .then_some("wall_budget_exhausted")
                        });
                        if let Some(reason) = expired {
                            if latest["phase"] == "reconciling" || latest["status"] == "starting" {
                                let _ = svc.fail(id, "evaluation_receipt_missing");
                            } else {
                                let _ = svc.stop(id, "timeout", reason);
                            }
                            continue;
                        }
                        if latest["phase"] == "reconciling" {
                            continue;
                        }
                    }
                    match svc.pending_retry(&latest) {
                        Ok(Some(pending)) => {
                            let recovery = svc.clone();
                            tokio::spawn(async move {
                                let _guard = _guard;
                                if let Err(error) = recovery.recover_command(&latest, &pending).await {
                                    tracing::warn!(run_id=latest["run_id"].as_str(), %error, "agent recovery deferred");
                                }
                            });
                            continue;
                        }
                        Err(error) => {
                            tracing::warn!(run_id=id, %error, "could not read pending command");
                            continue;
                        }
                        Ok(None) => {}
                    }
                    if latest["status"] == "running"
                        && now().saturating_sub(*last_probe.get(id).unwrap_or(&0)) >= 5
                    {
                        last_probe.insert(id.into(), now());
                        // A single unhealthy World must not block checks for all other runs.
                        let probe = svc.clone();
                        let id = id.to_owned();
                        tokio::spawn(async move {
                            let _guard = _guard;
                            match probe.progress_snapshot(&latest).await {
                                Ok(snapshot) if snapshot["revision"] != latest["world_revision"] => {
                                    if let Err(error) = probe.evaluate(&id, &snapshot, evaluations::custom(&latest)).await {
                                        tracing::warn!(run_id=id, %error, "could not reconcile World progress");
                                    }
                                }
                                Err(e) if e.to_string() == "world_session_lost" => {
                                    let _ = probe.fail(&id, "world_session_lost");
                                }
                                _ => {}
                            }
                        });
                        continue;
                    }
                    if latest["status"] == "stopping" {
                        // A large journal may take seconds to verify. Keep this
                        // run locked but let other runs continue sweeping.
                        let finalizer = svc.clone();
                        let id = id.to_owned();
                        tokio::spawn(async move {
                            let _guard = _guard;
                            if let Err(e) = finalizer.finalize(&id).await {
                                tracing::warn!(run_id=id,error=%e,"task run finalization deferred")
                            }
                        });
                    }
                }
            }
        });
    }
    pub async fn observer(&self, p: &Principal, id: &str) -> Result<Value> {
        ensure!(p.operator, "forbidden");
        Self::observer_access(&self.authorized(p, id)?)
    }
    fn observer_access(r: &Value) -> Result<Value> {
        ensure!(!terminal(r), "run_not_writable");
        Ok(
            json!({"format":"3dbox-observer-access-v1","sessionId":r["session"]["id"],"observerToken":r["session"]["observer_token"]}),
        )
    }
    fn report_file(&self, p: &Principal, id: &str) -> Result<(PathBuf, Option<String>)> {
        ensure!(p.operator, "forbidden");
        self.archive_file(id, &self.authorized(p, id)?)
    }
    fn archive_file(&self, id: &str, run: &Value) -> Result<(PathBuf, Option<String>)> {
        ensure!(run["archive_status"] == "ready", "replay_unavailable");
        let path = self.data_dir.join(format!("task-{id}.json"));
        Ok((path, run["artifact_sha256"].as_str().map(str::to_owned)))
    }
    pub fn report(&self, p: &Principal, id: &str) -> Result<Value> {
        let (path, _) = self.report_file(p, id)?;
        Ok(serde_json::from_slice(&std::fs::read(path)?)?)
    }
    pub fn integrations(&self, p: &Principal) -> Result<Value> {
        ensure!(p.operator, "forbidden");
        Ok(
            json!({"integrations":self.store.integrations()?.into_iter().map(|(_,v)|v).collect::<Vec<_>>()}),
        )
    }
    pub fn enroll(&self, p: &Principal, input: Value) -> Result<Value> {
        ensure!(p.operator, "forbidden");
        let label = field(&input, "label")?;
        ensure!(
            !label.trim().is_empty() && label.len() <= 100,
            "invalid_label"
        );
        ensure!(
            input.as_object().is_some_and(|m| m.keys().all(|k| [
                "label",
                "max_concurrency",
                "max_wall_seconds",
                "transport_demo",
                "evaluation_demo",
                "evaluation_only"
            ]
            .contains(&k.as_str()))),
            "invalid_arguments"
        );
        let demo = input
            .get("transport_demo")
            .map(|v| v.as_bool().context("invalid_arguments"))
            .transpose()?
            .unwrap_or(false);
        let evaluation_only = input
            .get("evaluation_only")
            .map(|v| v.as_bool().context("invalid_arguments"))
            .transpose()?
            .unwrap_or(false);
        ensure!(!evaluation_only || !demo, "invalid_arguments");
        let evaluation_demo = input
            .get("evaluation_demo")
            .map(|v| v.as_bool().context("invalid_arguments"))
            .transpose()?
            .unwrap_or(false);
        ensure!(!evaluation_demo || evaluation_only, "invalid_arguments");
        let max = input
            .get("max_concurrency")
            .map(|v| v.as_u64().context("invalid_limits"))
            .transpose()?
            .unwrap_or(2);
        let wall = input
            .get("max_wall_seconds")
            .map(|v| v.as_u64().context("invalid_limits"))
            .transpose()?
            .unwrap_or(1800);
        ensure!(
            (1..=4).contains(&max) && (60..=7200).contains(&wall),
            "invalid_limits"
        );
        let id = Uuid::new_v4().to_string();
        let token = secret();
        // Scope credentials when issued. Never expand existing grants or the
        // restricted transport and private evaluation identities on discovery.
        let allowed: Vec<_> = BUILTINS.iter()
            .map(|item| &item.scene)
            .filter(|s| !evaluation_only && (!demo || s["id"] == PARK_SCENE))
            .collect();
        let mut b = json!({"id":id,"label":label,
            "scenes":allowed.iter().map(|s| &s["id"]).collect::<Vec<_>>(),
            "roles":device_roles(allowed.iter().copied()),
            "scene_snapshots":!demo && !evaluation_only,
            "coordinator":true,"max_concurrency":max,"max_wall_seconds":wall,"expires_at":now()+30*86400,"revoked":false});
        if demo {
            b["transport_demo"] = json!(true);
            b["expires_at"] = json!(now()+600);
            b["max_wall_seconds"] = json!(300);
            b["max_concurrency"] = json!(1);
        }
        if evaluation_only {
            b["evaluation_only"] = json!(true);
        }
        // Only the one-click, in-tab survey Agent uses this disposable identity.
        // Limit its lifetime even when the tab closes without a revocation.
        if evaluation_demo {
            b["evaluation_demo"] = json!(true);
            b["expires_at"] = json!(now() + 3600);
            b["max_concurrency"] = json!(1);
        }
        self.store.enroll_integration(&id, &hash(&token), &b, now())?;
        Ok(json!({"integration":b,"token":token,"mcp_url":"/control/mcp/control"}))
    }
    pub fn revoke(&self, p: &Principal, id: &str) -> Result<Value> {
        ensure!(p.operator, "forbidden");
        let (h, mut b) = self
            .store
            .integrations()?
            .into_iter()
            .find(|(_, b)| b["id"] == id)
            .context("integration_not_found")?;
        b["revoked"] = json!(true);
        self.store.put_integration(id, &h, &b)?;
        for r in self.store.active_runs()? {
            if r["owner_id"] == id && !terminal(&r) {
                self.stop(field(&r, "run_id")?, "cancelled", "integration_revoked")?
            }
        }
        Ok(json!({"revoked":true}))
    }
}
fn field_str<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    field(v, k)
}
fn json_string(s: &str) -> Value {
    json!(s)
}

#[derive(Debug)]
pub struct ApiError(pub anyhow::Error);

pub(crate) fn tool_error(code: &str) -> Value {
    let mut body = json!({"error":code,"code":code,"message":code,
        "retryable":matches!(code,"outcome_unknown" | "run_reconciling" | "rate_limited")});
    if code == "rate_limited" {
        body["retry_after_ms"] = json!(1000);
    }
    if code == "run_reconciling" {
        body["message"] = json!("Read box_get_run.recovery. Wait for confirmation or retry only the pending tool with its original input. Observe again before issuing new commands.");
        body["retry_after_ms"] = json!(1000);
    }
    body
}
impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        Self(e)
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let code = self.0.to_string();
        let status = match code.as_str() {
            "unauthorized" => StatusCode::UNAUTHORIZED,
            "rate_limited" | "invitation_limit" => StatusCode::TOO_MANY_REQUESTS,
            "invitation_inactive" => StatusCode::GONE,
            "invitation_not_found" => StatusCode::NOT_FOUND,
            "random_uuid_required" | "invalid_invitation" | "secure_origin_required" => StatusCode::BAD_REQUEST,
            "invalid_run_limit" | "invalid_run_cursor" | "invalid_run_view" => StatusCode::BAD_REQUEST,
            "forbidden" | "integration_token_required" => StatusCode::FORBIDDEN,
            "run_not_found" | "integration_not_found" => StatusCode::NOT_FOUND,
            "outcome_unknown" | "world_session_lost" => StatusCode::BAD_GATEWAY,
            _ => StatusCode::CONFLICT,
        };
        let mut response = (
            status,
            [(header::CACHE_CONTROL, "no-store")],
            Json(tool_error(&code)),
        )
            .into_response();
        // Only the request-rate window resets every second. A pending
        // invitation or hourly quota will not be fixed by an immediate retry.
        if code == "rate_limited" {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, header::HeaderValue::from_static("1"));
        }
        response
    }
}

#[test]
fn only_transient_rate_limits_advertise_a_one_second_retry() {
    let limited = ApiError(anyhow!("rate_limited")).into_response();
    assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(limited.headers()[header::RETRY_AFTER], "1");
    assert_eq!(tool_error("rate_limited")["retry_after_ms"], 1000);
    let quota = ApiError(anyhow!("invitation_limit")).into_response();
    assert_eq!(quota.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(!quota.headers().contains_key(header::RETRY_AFTER));
    assert_eq!(tool_error("invitation_limit")["retryable"], false);
}

type ApiResult = std::result::Result<Json<Value>, ApiError>;
fn principal(s: &RunService, h: &HeaderMap) -> Result<Principal> {
    s.authenticate(bearer(h).context("unauthorized")?)
}
pub async fn auth(State(s): State<RunService>, req: Request<Body>, next: Next) -> Response {
    if !leaderboard::public_read_allowed(req.method(), req.uri().path()) {
        if let Err(e) = principal(&s, req.headers()) {
            return ApiError(e).into_response();
        }
    }
    check_source(req, next).await
}
async fn check_source(req: Request<Body>, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("");
    let target = reqwest::Url::parse(&format!("http://{host}"));
    let valid_host = target.as_ref().ok().is_some_and(|u| {
        let name = u.host_str().unwrap_or("").trim_matches(['[', ']']);
        !host.is_empty()
            && !host
                .chars()
                .any(|c| c.is_whitespace() || "\\/?#@%,".contains(c))
            && u.username().is_empty()
            && u.password().is_none()
            && u.path() == "/"
            && (name == "localhost"
                || name.parse::<std::net::IpAddr>().is_ok()
                || env::var("BOX_ALLOWED_HOSTS")
                    .unwrap_or_default()
                    .split(',')
                    .any(|s| s.trim().eq_ignore_ascii_case(name)))
    });
    if !valid_host {
        return ApiError(anyhow!("forbidden")).into_response();
    }
    if let Some(origin) = req.headers().get(header::ORIGIN) {
        let valid = origin
            .to_str()
            .ok()
            .and_then(|s| reqwest::Url::parse(s).ok().map(|u| (s, u)))
            .is_some_and(|(raw, u)| {
                matches!(u.scheme(), "http" | "https")
                    && u.origin().ascii_serialization() == raw
                    && reqwest::Url::parse(&format!("{}://{host}", u.scheme()))
                        .is_ok_and(|target| u.origin() == target.origin())
            });
        if !valid {
            return ApiError(anyhow!("forbidden")).into_response();
        }
    }
    next.run(req).await
}
pub fn router<S: Clone + Send + Sync + 'static>(svc: RunService) -> Router<S> {
    Router::new()
        .merge(invitations::management())
        .merge(leaderboard::router())
        .merge(evaluations::router())
        .route("/runs/v1/capabilities", get(capabilities))
        .route("/runs/v1/integrations", get(integrations).post(enroll))
        .route("/runs/v1/integrations/{id}", axum::routing::delete(revoke))
        .route("/runs/v1/runs", get(list).post(create))
        .route("/runs/v1/runs/{id}", get(get_run))
        .route("/runs/v1/runs/{id}/commands/{command}", post(command))
        .route("/runs/v1/runs/{id}/observations", get(observe))
        .route("/runs/v1/runs/{id}/observer", post(observer))
        .route("/runs/v1/runs/{id}/events", get(events))
        .route("/runs/v1/runs/{id}/events/stream", get(stream))
        .route("/runs/v1/runs/{id}/result", get(get_run))
        .route("/runs/v1/runs/{id}/report", get(report))
        .route("/runs/v1/tools/{tool}", post(tool_call))
        .layer(middleware::from_fn_with_state(svc.clone(), auth))
        .merge(invitations::agent().layer(middleware::from_fn(check_source)))
        .merge(watch::router().layer(middleware::from_fn(check_source)))
        .layer(DefaultBodyLimit::max(16384))
        .with_state(svc)
}
async fn capabilities(State(s): State<RunService>, h: HeaderMap) -> ApiResult {
    Ok(Json(s.capabilities(&principal(&s, &h)?)))
}
async fn integrations(State(s): State<RunService>, h: HeaderMap) -> ApiResult {
    Ok(Json(s.integrations(&principal(&s, &h)?)?))
}
async fn enroll(State(s): State<RunService>, h: HeaderMap, Json(v): Json<Value>) -> ApiResult {
    Ok(Json(s.enroll(&principal(&s, &h)?, v)?))
}
async fn revoke(State(s): State<RunService>, Path(id): Path<String>, h: HeaderMap) -> ApiResult {
    Ok(Json(s.revoke(&principal(&s, &h)?, &id)?))
}
#[derive(Deserialize)]
struct ListQuery {
    view: Option<String>,
    limit: Option<usize>,
    before: Option<String>,
}
async fn list(State(s): State<RunService>, h: HeaderMap, Query(q): Query<ListQuery>) -> ApiResult {
    let p = principal(&s, &h)?;
    match q.view.as_deref() {
        Some("summary") => Ok(Json(s.summary_page(&p, q)?)),
        None if q.limit.is_none() && q.before.is_none() => Ok(Json(s.list(&p)?)),
        _ => Err(anyhow!("invalid_run_view").into()),
    }
}
async fn create(State(s): State<RunService>, h: HeaderMap, Json(v): Json<Value>) -> ApiResult {
    Ok(Json(
        s.call(&principal(&s, &h)?, "box_create_run", v).await?,
    ))
}
#[derive(Deserialize)]
struct RunQuery {
    view: Option<String>,
}
async fn get_run(
    State(s): State<RunService>,
    Path(id): Path<String>,
    h: HeaderMap,
    Query(q): Query<RunQuery>,
) -> ApiResult {
    let p = principal(&s, &h)?;
    if let Some(view) = q.view {
        if view != "panel" {
            return Err(anyhow!("invalid_run_view").into());
        }
        return Ok(Json(s.panel(&p, &id)?));
    }
    Ok(Json(
        s.call(&p, "box_get_run", json!({"run_id":id}))
            .await?,
    ))
}
async fn command(
    State(s): State<RunService>,
    Path((id, c)): Path<(String, String)>,
    h: HeaderMap,
    Json(mut v): Json<Value>,
) -> ApiResult {
    ensure_object(&v)?;
    v["run_id"] = json!(id);
    Ok(Json(
        s.call(&principal(&s, &h)?, &format!("box_{c}"), v).await?,
    ))
}
async fn tool_call(
    State(s): State<RunService>,
    Path(name): Path<String>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult {
    Ok(Json(s.call(&principal(&s, &h)?, &name, v).await?))
}
fn ensure_object(v: &Value) -> Result<()> {
    ensure!(v.is_object(), "invalid_arguments");
    Ok(())
}
#[derive(Deserialize)]
struct ObservationQuery {
    view: String,
    agent_id: Option<String>,
}
async fn observe(
    State(s): State<RunService>,
    Path(id): Path<String>,
    h: HeaderMap,
    Query(q): Query<ObservationQuery>,
) -> ApiResult {
    let mut v = json!({"run_id":id,"view":q.view});
    if let Some(a) = q.agent_id {
        v["agent_id"] = json!(a)
    }
    Ok(Json(s.call(&principal(&s, &h)?, "box_observe", v).await?))
}
async fn observer(State(s): State<RunService>, Path(id): Path<String>, h: HeaderMap) -> ApiResult {
    Ok(Json(s.observer(&principal(&s, &h)?, &id).await?))
}
async fn report(
    State(s): State<RunService>,
    Path(id): Path<String>,
    h: HeaderMap,
) -> std::result::Result<Response, ApiError> {
    let (path, checksum) = s.report_file(&principal(&s, &h)?, &id)?;
    Ok(crate::artifact::download(path, checksum).await.context("replay_unavailable")?)
}
#[derive(Deserialize)]
struct EventQuery {
    #[serde(default)]
    after: u64,
    limit: Option<u64>,
}
async fn events(
    State(s): State<RunService>,
    Path(id): Path<String>,
    h: HeaderMap,
    Query(q): Query<EventQuery>,
) -> ApiResult {
    Ok(Json(
        s.call(
            &principal(&s, &h)?,
            "box_get_events",
            json!({"run_id":id,"after_seq":q.after,"limit":q.limit.unwrap_or(100)}),
        )
        .await?,
    ))
}
async fn stream(
    State(s): State<RunService>,
    Path(id): Path<String>,
    h: HeaderMap,
    Query(q): Query<EventQuery>,
) -> std::result::Result<Response, ApiError> {
    let p = principal(&s, &h)?;
    let run = s.authorized(&p, &id)?;
    if evaluations::custom(&run) && !p.operator {
        return Err(anyhow!("forbidden").into());
    }
    let token = bearer(&h).unwrap().to_string();
    event_stream(s, id, q.after, StreamAccess::Authenticated { token, operator: p.operator })
}

enum StreamAccess {
    Authenticated { token: String, operator: bool },
    Watch,
}

fn event_stream(
    s: RunService,
    id: String,
    after: u64,
    access: StreamAccess,
) -> std::result::Result<Response, ApiError> {
    let permit = s
        .streams
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError(anyhow!("rate_limited")))?;
    let events = async_stream::stream! {
        let _permit = permit;
        let mut cursor = after;
        loop {
            if let StreamAccess::Authenticated { token, .. } = &access {
                if s.authenticate(token).is_err() { break; }
            }
            let Ok(batch) = s.store.events(&id, cursor, 100) else { break };
            let catching_up = batch.len() == 100;
            for mut e in batch {
                cursor = e["seq"].as_u64().unwrap();
                match access {
                    StreamAccess::Watch => watch::project_event(&mut e),
                    StreamAccess::Authenticated { operator: false, .. } if e["kind"] == "world.updated" => {
                        e["payload"] = json!({"scope":"console_only"});
                    }
                    _ => {}
                }
                yield Ok::<_,std::convert::Infallible>(Event::default()
                    .id(cursor.to_string()).event("run").data(e.to_string()));
                if matches!(access, StreamAccess::Watch) && e["kind"] == "run.finished" { return; }
            }
            if catching_up {
                tokio::task::yield_now().await;
            } else {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    };
    let mut response = Sse::new(events)
        .keep_alive(KeepAlive::default().interval(Duration::from_secs(10)))
        .into_response();
    response
        .headers_mut()
        .insert("x-accel-buffering", "no".parse().unwrap());
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    Ok(response)
}
