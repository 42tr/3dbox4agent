//! Scene prompt status and single-run invitations. Temporary credentials never enter the
//! integration registry, so neither the regular task API nor MCP accepts them.
use super::*;
use hmac::{Hmac, KeyInit, Mac};
use rusqlite::{params, OptionalExtension, Transaction};

const CLAIM_SECONDS: u64 = 10 * 60;
const RESUME_SECONDS: u64 = 5 * 60;
const WALL_SECONDS: u64 = 900;
const RESULT_GRACE: u64 = 60;
const MAX_ACTIVE: u64 = 4;
const MAX_PENDING: u64 = 12;
const MAX_PER_HOUR: u64 = 60;
const PROMPT_LIFETIME: u64 = 3600;
const TOOLS_PATH: &str = "/control/runs/v1/invitations/tools/";

static TESTS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../control/schemas/quick-tests.v1.json"))
        .expect("embedded task templates")
});

static CUSTOM: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../control/schemas/custom-test.v1.json"))
        .expect("embedded custom test")
});

#[derive(PartialEq)]
enum Workflow {
    Dispatch,
    Tour,
    Explore(i32),
}
static TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| quick_tools(Workflow::Dispatch));
static TOUR_TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| quick_tools(Workflow::Tour));
static MAZE_TOOLS: LazyLock<BTreeMap<&str, Vec<Value>>> = LazyLock::new(|| {
    maze::LEVELS.iter().map(|level| {
        (level.id.as_str(), quick_tools(Workflow::Explore(level.half())))
    }).collect()
});

pub(super) fn tour_instructions() -> impl Iterator<Item = &'static str> {
    TESTS[maze::GARDEN]["instructions"]
        .as_array()
        .expect("garden steps")
        .iter()
        .map(|step| step.as_str().expect("garden instruction"))
}

fn tools_for(run: &Value) -> Result<&'static Vec<Value>> {
    if maze::enabled(run) {
        let level = maze::run_level(run)?;
        MAZE_TOOLS.get(level.id.as_str()).context("invalid_maze_config")
    } else if run["scene_id"] == maze::GARDEN {
        Ok(&TOUR_TOOLS)
    } else {
        Ok(&TOOLS)
    }
}

fn quick_tools(workflow: Workflow) -> Vec<Value> {
    let exploration = matches!(workflow, Workflow::Explore(_));
    let tour = workflow == Workflow::Tour;
    let mut tools = tool_definitions();
    tools.retain(|tool| {
        (exploration && tool["name"] == "box_step") || matches!(
            tool["name"].as_str(),
            Some(
                "box_get_run"
                    | "box_observe"
                    | "box_assign_task"
                    | "box_submit_action"
                    | "box_advance"
            )
        )
    });
    for tool in &mut tools {
        let fields = match tool["name"].as_str() {
            Some("box_step") => "Submit the same action as box_submit_action plus expected_revision. Advance up to 4 ticks and read run and observation. Retry with the identical body and action.requestId.",
            Some("box_observe") if exploration => "Use view=agent, agent_id=rover-1. Read observation.position, moves, pending_action, at_exit, exit_assigned.",
            Some("box_assign_task") if exploration => "Assign exit to rover-1 only after driving through the north gate and observing at_exit=true. Check decision.status.",
            Some("box_submit_action") if exploration => "Use move with one of observation.moves as direction. After assigning exit use work_task. Check action.status.",
            Some("box_observe") if tour => "Use coordinator for dispatch. Use agent with agent_id=rover-1 for self, moves, actions and assignedTasks.",
            Some("box_assign_task") if tour => "Assign the next survey to rover-1. Assignment does not move the rover.",
            Some("box_submit_action") if tour => "Move straight using direction. Use work_task only when the active task is withinReach.",
            Some("box_get_run") => "The response itself is the run. Read status and phase. At termination check result.success and result.reason if present, otherwise report status and reason.",
            Some("box_observe") => "Read observation.tasks and observation.active with view=coordinator. For view=agent supply agent_id and read observation.self and observation.actions.",
            Some("box_assign_task") => "Check decision.status. If accepted, submit execute_task to start work.",
            Some("box_submit_action") => "Check action.status. Pending or accepted means submitted. Use action.requestId for retries.",
            Some("box_advance") => "Advance up to max_ticks or 2 wall seconds. Read run.status and run.phase after each segment. Use a new request_id to continue from the returned revision.",
            _ => unreachable!(),
        };
        tool["description"] = json!(fields);
        if exploration {
            let schema = &mut tool["inputSchema"];
            let props = &mut schema["properties"];
            if let Some(agent) = props.get_mut("agent_id") {
                agent["enum"] = json!(["rover-1"]);
            }
            if let Some(task) = props.get_mut("task_id") {
                task["enum"] = json!(["exit"]);
            }
            if let Some(view) = props.get_mut("view") {
                view["enum"] = json!(["agent"]);
                props.as_object_mut().unwrap().remove("include_device");
                schema["required"] = json!(["run_id", "view", "agent_id"]);
            }
        }
        if tool["name"] == "box_submit_action" || tool["name"] == "box_step" {
            tool["inputSchema"]["properties"]["action"]["oneOf"]
                .as_array_mut()
                .expect("action variants")
                .retain_mut(|schema| {
                    let props = &mut schema["properties"];
                    if !exploration && !tour {
                        return props["type"]["enum"] == json!(["execute_task"]);
                    }
                    if props["type"]["enum"] == json!(["work_task"]) {
                        props.as_object_mut().unwrap().remove("operation");
                        if exploration {
                            props["taskId"]["enum"] = json!(["exit"]);
                        }
                        return true;
                    }
                    if let Some(direction) = props.get_mut("direction") {
                        if tour {
                            direction["properties"]["distanceM"]["maximum"] = json!(30);
                            direction["properties"]["distanceM"]["minimum"] = json!(0.5);
                            return true;
                        }
                        if let Workflow::Explore(half) = workflow {
                            direction["properties"]["bearingDeg"]["enum"] = json!([0, 90, 180, 270]);
                            let mut distances = vec![maze::EXIT_DISTANCE, half, 2 * half];
                            distances.dedup();
                            direction["properties"]["distanceM"]["enum"] = json!(distances);
                        }
                        return true;
                    }
                    false
                });
        }
    }
    tools
}

pub(super) fn management() -> Router<RunService> {
    Router::new()
        .route(
            "/runs/v1/prompt-runs/{request}",
            get(prompt_runs).post(stage),
        )
        .route("/runs/v1/invitations", post(issue))
        // Only authenticated operators can submit a World snapshot. Allow
        // JSON escaping of a 60 KB scene, keeping the tool limits unchanged.
        .layer(DefaultBodyLimit::max(128 * 1024))
        .route("/runs/v1/invitations/{id}", get(status).delete(revoke))
        .route("/runs/v1/invitations/{id}/resume", post(issue_resume))
}

pub(super) fn agent() -> Router<RunService> {
    Router::new()
        .route("/runs/v1/invitations/claim", post(claim))
        .route("/runs/v1/invitations/tools/{name}", post(tool))
}

type Reply = std::result::Result<Response, ApiError>;
fn reply(body: Value) -> Reply {
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(body)).into_response())
}

fn operator(s: &RunService, h: &HeaderMap) -> Result<()> {
    ensure!(principal(s, h)?.operator, "forbidden");
    Ok(())
}

fn trusted_origin(value: &str) -> Result<String> {
    let url = reqwest::Url::parse(value).context("secure_origin_required")?;
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    let local = host == "localhost"
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    ensure!(
        (url.scheme() == "https" || (url.scheme() == "http" && local))
            && url.origin().ascii_serialization() == value,
        "secure_origin_required"
    );
    Ok(value.to_string())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    scene_id: String,
    seed: u32,
    physics_mode: String,
    scene_json: Option<String>,
    maze_mode: Option<String>,
    maze_difficulty: Option<String>,
}

fn input(settings: Settings, id: &str) -> Result<Value> {
    ensure!(settings.maze_difficulty.is_none() || settings.maze_mode.is_some(), "invalid_maze_config");
    let template = if let Some(mode) = &settings.maze_mode {
        ensure!(
            mode == "explore"
                && settings.scene_id == maze::GARDEN
                && settings.physics_mode == "kinematic"
                && settings.scene_json.is_none(),
            "invalid_maze_config"
        );
        &*maze::TEMPLATE
    } else if settings.scene_json.is_some() {
        ensure!(
            scene_catalog::find(&settings.scene_id).is_none(),
            "scene_id_reserved"
        );
        &*CUSTOM
    } else {
        &TESTS[&settings.scene_id]
    };
    ensure!(template.is_object(), "scene_not_supported");
    ensure!(
        matches!(settings.physics_mode.as_str(), "kinematic" | "rapier"),
        "invalid_invitation"
    );
    let mut task = json!({
        "request_id":id, "scene_id":settings.scene_id, "objective":template["objective"],
        "config":{"seed":settings.seed, "physics_mode":settings.physics_mode,
            "dispatch_mode":"external", "execution_mode":"agent", "max_ticks":1000,
            "max_wall_seconds":WALL_SECONDS, "idle_timeout_seconds":300}
    });
    if settings.scene_id == maze::GARDEN {
        task["config"]["execution_mode"] = json!("primitive");
    }
    if settings.maze_mode.is_some() {
        let level = maze::difficulty(settings.maze_difficulty.as_deref())?;
        task["config"]["maze_mode"] = json!("explore");
        task["config"]["maze_difficulty"] = json!(level.id);
        task["config"]["max_ticks"] = json!(level.invitation_ticks);
    } else if settings.scene_id == maze::GARDEN {
        // Visiting every corridor in both directions can take over 1,000 ticks.
        task["config"]["max_ticks"] = json!(2000);
    }
    if let Some(raw) = settings.scene_json {
        ensure!(raw.len() <= 60_000, "scene_too_large");
        task["scene_sha256"] = json!(hash(&raw));
        task["scene_json"] = json!(raw);
    }
    Ok(task)
}

// Only the operator can supply a scene. Validate the compiled World data
// without starting a session. No editor document, models or exam are needed.
async fn prepare(s: &RunService, v: Value, id: &str) -> Result<Value> {
    let task = input(serde_json::from_value(v).context("invalid_invitation")?, id)?;
    if let Some(raw) = task["scene_json"].as_str() {
        let scene: Value = serde_json::from_str(raw).context("invalid_task_scene")?;
        ensure!(
            scene["id"] == task["scene_id"]
                && scene["tasks"].as_array().is_some_and(|a| !a.is_empty())
                && scene["agents"].as_array().is_some_and(|a| !a.is_empty()),
            "invalid_task_scene"
        );
        let check = s
            .world(
                "POST",
                "/scene-diagnostics",
                None,
                Some(json!({"scene":scene})),
            )
            .await
            .context("invalid_task_scene")?;
        ensure!(check["sceneId"] == task["scene_id"], "invalid_task_scene");
    }
    Ok(task)
}

fn take_snapshot(task: &mut Value) -> Result<Option<Value>> {
    let Some(raw) = task
        .as_object_mut()
        .context("invalid_task_scene")?
        .remove("scene_json")
    else {
        return Ok(None);
    };
    let raw = raw.as_str().context("invalid_task_scene")?;
    ensure!(task["scene_sha256"] == hash(raw), "scene_version_changed");
    Ok(Some(
        serde_json::from_str(raw).context("invalid_task_scene")?,
    ))
}

// A custom MCP prompt is bound to the operator's exact test, including the
// request ID. A regular integration cannot upload a scene or enumerate drafts.
async fn stage(
    State(s): State<RunService>,
    h: HeaderMap,
    Path(request): Path<String>,
    Json(v): Json<Value>,
) -> Reply {
    operator(&s, &h)?;
    s.rate_limit("scene-prompt", 4)?;
    trusted_origin(
        h.get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(s.console_url.trim_end_matches('/')),
    )?;
    let uuid = Uuid::parse_str(&request).context("random_uuid_required")?;
    if uuid.get_version_num() != 4 || uuid.to_string() != request {
        return Err(anyhow!("random_uuid_required").into());
    }
    let mut task = prepare(&s, v, &request).await?;
    if !task["scene_json"].is_string() {
        return Err(anyhow!("invalid_task_scene").into());
    }
    // Permanent integrations use their normal budgets.
    task["config"].as_object_mut().unwrap().retain(|k, _| {
        matches!(
            k.as_str(),
            "seed" | "physics_mode" | "dispatch_mode" | "execution_mode"
        )
    });
    let time = now();
    s.store.transaction(|tx| {
        tx.execute(
            "DELETE FROM task_scene_prompts WHERE created_at<=?",
            [time.saturating_sub(PROMPT_LIFETIME)],
        )?;
        let previous: Option<String> = tx
            .query_row(
                "SELECT input FROM task_scene_prompts WHERE request=?",
                [&request],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(raw) = previous {
            ensure!(
                serde_json::from_str::<Value>(&raw)? == task,
                "request_id_conflict"
            );
            tx.execute(
                "UPDATE task_scene_prompts SET created_at=? WHERE request=?",
                params![time, request],
            )?;
        } else {
            let count: u64 =
                tx.query_row("SELECT count(*) FROM task_scene_prompts", [], |r| r.get(0))?;
            ensure!(count < MAX_PER_HOUR, "invitation_limit");
            tx.execute(
                "INSERT INTO task_scene_prompts VALUES (?,?,?)",
                params![request, time, task.to_string()],
            )?;
        }
        Ok(())
    })?;
    reply(
        json!({"scene_sha256":task["scene_sha256"],"scene_id":task["scene_id"],"request_id":request}),
    )
}

struct PreparedScene {
    task: Value,
    world: Value,
}

fn staged(s: &RunService, p: &Principal, request: &str, scene: &str) -> Result<PreparedScene> {
    ensure!(
        p.scopes["scene_snapshots"] == true && p.scopes["coordinator"] == true,
        "forbidden"
    );
    let (task, world) = s.store.transaction(|tx| {
        // Receipt retries still work after the prompt itself has expired.
        let existing: Option<String> = tx
            .query_row(
                "SELECT body FROM task_runs WHERE owner=? AND request=?",
                params![p.id, request],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(raw) = existing {
            let mut run: Value = serde_json::from_str(&raw)?;
            ensure!(run["scene_sha256"].is_string(), "request_id_conflict");
            return Ok((run["scene_prompt"].take(), run["scene"].take()));
        }
        let raw: String = tx
            .query_row(
                "SELECT input FROM task_scene_prompts WHERE request=? AND created_at>?",
                params![request, now().saturating_sub(PROMPT_LIFETIME)],
                |r| r.get(0),
            )
            .optional()?
            .context("scene_not_supported")?;
        let mut task = serde_json::from_str(&raw)?;
        let world = take_snapshot(&mut task)?.context("invalid_task_scene")?;
        Ok((task, world))
    })?;
    ensure!(task["scene_id"] == scene, "scene_not_supported");
    Ok(PreparedScene { task, world })
}

pub(super) fn describe_scene(
    s: &RunService,
    p: &Principal,
    request: &str,
    scene: &str,
) -> Result<Value> {
    let PreparedScene { task, world } = staged(s, p, request, scene)?;
    let tasks = world["tasks"].as_array().context("invalid_task_scene")?;
    Ok(json!({"id":scene,"scene_sha256":task["scene_sha256"],
        "objective":task["objective"],"task_ids":tasks.iter().map(|t| &t["id"]).collect::<Vec<_>>() }))
}

pub(super) fn resolve_scene(s: &RunService, p: &Principal, input: &Value) -> Result<Value> {
    let PreparedScene { task, world } =
        staged(s, p, field(input, "request_id")?, field(input, "scene_id")?)?;
    ensure!(input == &task, "scene_version_changed");
    Ok(world)
}

async fn issue(State(s): State<RunService>, h: HeaderMap, Json(v): Json<Value>) -> Reply {
    operator(&s, &h)?;
    s.rate_limit("invitation-issue", 4)?;
    // check_source has already compared Origin with the original Console Host.
    let origin = trusted_origin(
        h.get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(s.console_url.trim_end_matches('/')),
    )?;
    let id = Uuid::new_v4().to_string();
    let task = prepare(&s, v, &id).await?;
    let scene_hash = match task["scene_sha256"].as_str() {
        Some(digest) => digest.to_string(),
        None => hash(builtin(field(&task, "scene_id")?)?.source),
    };
    let code = format!("box_invite_{}", secret());
    let created = now();
    let expires = created + CLAIM_SECONDS;
    s.store.transaction(|tx| {
        tx.execute("DELETE FROM task_invitation_resumes WHERE expires_at<=?", [created])?;
        tx.execute("DELETE FROM task_invitations WHERE created_at < ?", [created.saturating_sub(86400)])?;
        let (recent, pending): (u64, u64) = tx.query_row(
            "SELECT count(*),count(*) FILTER (WHERE revoked=0 AND access_hash IS NULL AND expires_at>?)
             FROM task_invitations WHERE created_at>?",
            params![created,created.saturating_sub(3600)], |row| Ok((row.get(0)?,row.get(1)?))
        )?;
        ensure!(recent < MAX_PER_HOUR && pending < MAX_PENDING, "invitation_limit");
        tx.execute(
            "INSERT INTO task_invitations(id,code_hash,created_at,expires_at,origin,scene_hash,input)
             VALUES (?,?,?,?,?,?,?)",
            params![id,hash(&code),created,expires,origin,scene_hash,task.to_string()])?;
        Ok(())
    })?;
    reply(
        json!({"id":id,"code":code,"status":"waiting","server_time":created,
        "expires_at":expires,"scene_id":task["scene_id"],"scene_sha256":task["scene_sha256"],
        "config":task["config"],"objective":task["objective"]}),
    )
}

pub(super) fn idle_timeout(run: &Value) -> u64 {
    if run["first_observed_at"].is_null() && run["first_command_at"].is_null() {
        if let Some(startup) = run["startup_timeout_seconds"].as_u64() {
            return startup;
        }
    }
    run["config"]["idle_timeout_seconds"].as_u64().unwrap_or(300)
}

pub(super) fn budget(run: &Value) -> Value {
    let limit: u64 = if run["scene_id"] == maze::GARDEN { 1800 } else { 1000 };
    let used = run["actions_used"].as_u64().unwrap_or(0);
    let now = now();
    let wall = run["deadline"].as_u64().unwrap_or(0).saturating_sub(now);
    let ticks = run["config"]["max_ticks"].as_u64().unwrap_or(0);
    json!({
        "as_of":now, "max_actions":limit, "remaining_actions":limit.saturating_sub(used),
        "remaining_ticks":ticks.saturating_sub(run["tick"].as_u64().unwrap_or(0)),
        "remaining_seconds":wall,
        "idle_timeout_seconds":idle_timeout(run)
    })
}

fn progress(view: &mut Value, run: &Value) {
    view["budget"] = budget(run);
    view["agent_stage"] = json!(if terminal(run) || run["status"] == "stopping" {
        "finished"
    } else if run["phase"] == "reconciling" {
        "reconciling"
    } else if !run["first_command_at"].is_null() || run["tick"].as_u64().unwrap_or(0) > 0 {
        "executing"
    } else if !run["first_observed_at"].is_null() {
        "observed"
    } else {
        "claimed"
    });
    view["console_path"] = json!(watch::path(run));
    if let Some(score) = run.get("maze_score") {
        view["maze_score"] = score.clone();
    }
    for key in [
        "run_id",
        "control_epoch",
        "status",
        "phase",
        "tick",
        "result",
        "reason",
        "archive_status",
        "deadline",
    ] {
        view[key] = run[key].clone();
    }
}

// The client picks a random, non-secret MCP create_run request ID. It is
// unique per owner, not across owners. Never guess which of two Agents to show.
async fn prompt_runs(
    State(s): State<RunService>,
    h: HeaderMap,
    Path(request): Path<String>,
) -> Reply {
    operator(&s, &h)?;
    Uuid::parse_str(&request).context("invalid_run_view")?;
    let result = s.store.transaction(|tx| {
        let mut query = tx.prepare_cached("SELECT body FROM task_runs WHERE request=? LIMIT 2")?;
        let mut rows = query.query([request])?;
        let Some(row) = rows.next()? else {
            return Ok(json!({"run":null}));
        };
        let r: Value = serde_json::from_str(row.get_ref(0)?.as_str()?)?;
        if rows.next()?.is_some() {
            return Ok(json!({"ambiguous":true}));
        }
        let scene = field(&r, "scene_id")?;
        let objective = if maze::enabled(&r) {
            &maze::TEMPLATE["objective"]
        } else if r["scene_sha256"].is_string() {
            &CUSTOM["objective"]
        } else {
            &TESTS[scene]["objective"]
        };
        ensure!(
            objective.is_object()
                && !is_trial(&r)
                && r["evaluation"].is_null()
                && r["config"]["experiment"].is_null()
                && r["config"]["execution_mode"] == if scene == maze::GARDEN { "primitive" } else { "agent" }
                && r["config"]["dispatch_mode"] == "external"
                && r["objective"]["type"] == objective["type"]
                && r["objective"]["instruction"] == objective["instruction"]
                && (objective["type"] == "scene_completed"
                    || r["objective"]["task_ids"] == objective["task_ids"]),
            "invalid_run_view"
        );
        let mut view = json!({"scene_id":scene,"scene_sha256":r["scene_sha256"],"objective":objective,
            "config":{"seed":r["config"]["seed"],"physics_mode":r["config"]["physics_mode"]}});
        if maze::enabled(&r) {
            view["config"]["maze_mode"] = json!("explore");
            view["config"]["maze_difficulty"] = json!(maze::run_level(&r)?.id);
        }
        progress(&mut view, &r);
        Ok(json!({"run":view}))
    })?;
    reply(result)
}

fn read_status(tx: &Transaction<'_>, id: &str) -> Result<Value> {
    let (expires, revoked, task, run): (u64, bool, String, Option<String>) = tx
        .query_row(
            "SELECT i.expires_at,i.revoked,i.input,r.body FROM task_invitations i
         LEFT JOIN task_runs r ON r.owner='invite-'||i.id AND r.request=i.id WHERE i.id=?",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?
        .context("invitation_not_found")?;
    let task: Value = serde_json::from_str(&task)?;
    let time = now();
    let mut view = json!({"id":id,"server_time":time,"expires_at":expires,
        "scene_id":task["scene_id"],"scene_sha256":task["scene_sha256"],
        "config":task["config"],"objective":task["objective"]});
    if let Some(raw) = run {
        let r: Value = serde_json::from_str(&raw)?;
        progress(&mut view, &r);
        if let Ok(expires) = resume_until(&r, time) {
            view["resume_until"] = json!(expires);
        }
    } else {
        view["status"] = json!(if revoked {
            "revoked"
        } else if expires <= time {
            "expired"
        } else {
            "waiting"
        });
    }
    Ok(view)
}

async fn status(State(s): State<RunService>, h: HeaderMap, Path(id): Path<String>) -> Reply {
    operator(&s, &h)?;
    // A Console poll is not activity by the Agent and must not keep it alive.
    reply(s.store.transaction(|tx| read_status(tx, &id))?)
}

async fn revoke(State(s): State<RunService>, h: HeaderMap, Path(id): Path<String>) -> Reply {
    operator(&s, &h)?;
    reply(s.store.transaction(|tx| {
        let view = read_status(tx, &id)?;
        ensure!(view["run_id"].is_null(), "already_claimed");
        if view["status"] == "waiting" {
            tx.execute("UPDATE task_invitations SET revoked=1 WHERE id=?", [&id])?;
            return read_status(tx, &id);
        }
        Ok(view)
    })?)
}

// A replacement belongs to a single, already running World. Neither issuing
// nor exchanging it counts as Agent activity or renews the original budgets.
fn resume_until(run: &Value, time: u64) -> Result<u64> {
    ensure!(
        is_trial(run) && run["status"] == "running" && run["phase"] == "waiting_for_agent",
        "run_not_writable"
    );
    let idle = run["last_active"]
        .as_u64()
        .context("invalid_run")?
        .saturating_add(idle_timeout(run));
    let end = idle.min(run["deadline"].as_u64().context("invalid_run")?);
    ensure!(time < end, "invitation_inactive");
    Ok(end.min(time + RESUME_SECONDS))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Resume {
    run_id: String,
}

async fn issue_resume(
    State(s): State<RunService>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(Resume { run_id }): Json<Resume>,
) -> Reply {
    operator(&s, &h)?;
    s.rate_limit("invitation-resume", 4)?;
    let origin = trusted_origin(
        h.get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(s.console_url.trim_end_matches('/')),
    )?;
    let code = format!("box_resume_{}", secret());
    reply(s.store.transaction(|tx| {
        let raw: String = tx
            .query_row(
                "SELECT r.body FROM task_runs r JOIN task_invitations i
             ON r.owner='invite-'||i.id AND r.request=i.id
             WHERE r.id=? AND i.id=? AND i.origin=? AND i.revoked=0 AND i.access_hash IS NOT NULL",
                params![run_id, id, origin],
                |row| row.get(0),
            )
            .optional()?
            .context("invitation_not_found")?;
        let run: Value = serde_json::from_str(&raw)?;
        let time = now();
        let expires = resume_until(&run, time)?;
        // Supersede any unclaimed replacement. The current controller can
        // keep working if the operator never delivers this prompt.
        tx.execute(
            "INSERT OR REPLACE INTO task_invitation_resumes(run,code_hash,expires_at)
             VALUES (?,?,?)",
            params![run_id, hash(&code), expires],
        )?;
        Ok(json!({"run_id":run_id,"code":code,"server_time":time,"expires_at":expires}))
    })?)
}

// Serialize a handoff with tools already in flight, independently of the
// World command lock taken inside RunService::call.
fn invitation_lock(s: &RunService, run_id: &str) -> Arc<AsyncMutex<()>> {
    s.lock(&format!("invitation:{run_id}"))
}

async fn redeem_resume(s: &RunService, code: &str, token: &str) -> Result<Value> {
    let digest = hash(code);
    let run_id: String = s.store.transaction(|tx| {
        tx.query_row(
            "SELECT run FROM task_invitation_resumes WHERE code_hash=?",
            [&digest],
            |r| r.get(0),
        )
        .optional()?
        .context("unauthorized")
    })?;
    let _guard = invitation_lock(s, &run_id).lock_owned().await;
    s.store.transaction(|tx| {
        let (id, origin, raw, old, claimed): (String, String, String, String, bool) = tx
            .query_row(
                "SELECT i.id,i.origin,r.body,i.access_hash,c.claimed FROM task_invitation_resumes c
             JOIN task_runs r ON r.id=c.run JOIN task_invitations i
             ON r.owner='invite-'||i.id AND r.request=i.id
             WHERE c.run=? AND c.code_hash=? AND c.expires_at>? AND i.revoked=0",
                params![run_id, digest, now()],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()?
            .context("invitation_inactive")?;
        let run: Value = serde_json::from_str(&raw)?;
        resume_until(&run, now())?;
        let access = hash(token);
        if claimed {
            ensure!(
                bool::from(old.as_bytes().ct_eq(access.as_bytes())),
                "already_claimed"
            );
        } else {
            tx.execute(
                "UPDATE task_invitations SET access_hash=? WHERE id=?",
                params![access, id],
            )?;
            tx.execute(
                "UPDATE task_invitation_resumes SET claimed=1 WHERE run=?",
                [&run_id],
            )?;
        }
        grant(s.summary(&run), &origin, token)
    })
}

// A retry needs the original random request ID and the invitation. Neither
// that request ID nor either bearer is stored. The run request ID is public
// and independent of the proof needed to recover a lost claim response.
fn access_token(code: &str, body: &Value) -> Result<String> {
    let raw = body["request_id"]
        .as_str()
        .context("random_uuid_required")?;
    let request = Uuid::parse_str(raw).context("random_uuid_required")?;
    ensure!(
        body.as_object().is_some_and(|m| m.len() == 1)
            && request.get_version_num() == 4
            && request.get_variant() == uuid::Variant::RFC4122
            && request.to_string().eq_ignore_ascii_case(raw),
        "random_uuid_required"
    );
    let mut mac = Hmac::<Sha256>::new_from_slice(code.as_bytes()).expect("HMAC key");
    mac.update(b"3dbox/invitation/access/v1");
    mac.update(request.as_bytes());
    Ok(format!(
        "box_test_{}",
        crate::hex(&mac.finalize().into_bytes())
    ))
}

pub(super) struct Claim {
    id: String,
    access_hash: String,
}
impl Claim {
    pub(super) fn accept(&self, tx: &Transaction<'_>) -> Result<()> {
        let previous: Option<String> = tx.query_row(
            "SELECT access_hash FROM task_invitations WHERE id=? AND revoked=0 AND expires_at>?",
            params![self.id,now()], |row| row.get(0)
        ).optional()?.context("invitation_inactive")?;
        if let Some(digest) = previous {
            ensure!(
                bool::from(digest.as_bytes().ct_eq(self.access_hash.as_bytes())),
                "already_claimed"
            );
            return Ok(());
        }
        let active: u64 = tx.query_row(
            "SELECT count(*) FROM task_runs WHERE owner GLOB 'invite-*'
             AND json_extract(body,'$.status') IN ('starting','running','stopping')",
            [],
            |row| row.get(0),
        )?;
        ensure!(active < MAX_ACTIVE, "run_concurrency_limit");
        tx.execute(
            "UPDATE task_invitations SET access_hash=? WHERE id=?",
            params![self.access_hash, self.id],
        )?;
        Ok(())
    }
}

fn identity(id: &str, scene: &Value, run_id: Option<&str>) -> Principal {
    Principal {
        id: format!("invite-{id}"),
        operator: false,
        scopes: json!({"label":"一次测试 · Agent 接入","scenes":[scene["id"]],
            "coordinator":true,"roles":device_roles([scene]),"max_concurrency":1,
            "max_wall_seconds":WALL_SECONDS,"invitation_run_id":run_id}),
    }
}
pub(super) fn recovery_identity(s: &RunService, run: &Value) -> Result<Principal> {
    let id = field(run, "request_id")?;
    ensure!(run["owner_id"] == format!("invite-{id}"), "forbidden");
    s.store.transaction(|tx| {
        tx.query_row("SELECT 1 FROM task_invitations WHERE id=? AND revoked=0 AND access_hash IS NOT NULL",
            [id], |_| Ok(())).context("invitation_inactive")
    })?;
    let scene = if run["scene_sha256"].is_string() {
        &run["scene"]
    } else {
        &builtin(field(run, "scene_id")?)?.scene
    };
    Ok(identity(id, scene, Some(field(run, "run_id")?)))
}

pub(super) fn is_trial(run: &Value) -> bool {
    run["owner_id"]
        .as_str()
        .is_some_and(|id| id.starts_with("invite-"))
}
pub(super) fn owns_run(p: &Principal, run: &Value) -> bool {
    is_trial(run) && run["owner_id"] == p.id && p.scopes["invitation_run_id"] == run["run_id"]
}

fn present(run: &mut Value, origin: &str) -> Result<()> {
    // Invitations use the issuing Console's verified origin, including when
    // BOX_CONSOLE_URL points at a different interface on the same host.
    let (_, fragment) = field(run, "console_url")?.split_once('#').context("invalid_run")?;
    let link = format!("{origin}/#{fragment}");
    // Keep the worker's context small on every advance. Build digests,
    // operator metadata and detailed evidence stay in the Console archive.
    run.as_object_mut()
        .context("invalid_run")?
        .retain(|key, _| {
            matches!(
                key.as_str(),
                "run_id"
                    | "scene_id"
                    | "scene_sha256"
                    | "objective"
                    | "config"
                    | "agents"
                    | "deadline"
                    | "status"
                    | "phase"
                    | "tick"
                    | "control_epoch"
                    | "world_revision"
                    | "next_actions"
                    | "conditions"
                    | "maze_score"
                    | "result"
                    | "reason"
                    | "archive_status"
                    | "budget"
                    | "recovery"
            )
        });
    run["console_url"] = json!(link);
    if terminal(run) || run["status"] == "stopping" || run["phase"] == "paused" || run["recovery"].is_object() {
        run["next_actions"] = json!(["box_get_run"]);
    }
    Ok(())
}

async fn claim(State(s): State<RunService>, h: HeaderMap, Json(v): Json<Value>) -> Reply {
    let start = std::time::Instant::now();
    let result = redeem(&s, &h, v).await;
    match &result {
        Ok(grant) => tracing::info!(run_id=grant["run"]["run_id"].as_str(),
            elapsed_ms=start.elapsed().as_millis() as u64, "agent invitation claimed"),
        Err(error) => tracing::warn!(code=log_code(error), elapsed_ms=start.elapsed().as_millis() as u64,
            "agent invitation rejected"),
    }
    reply(result?)
}

async fn redeem(s: &RunService, h: &HeaderMap, v: Value) -> Result<Value> {
    s.rate_limit("invitation-claim", 32)?;
    let code = bearer(h)
        .filter(|t| t.starts_with("box_invite_") || t.starts_with("box_resume_"))
        .context("unauthorized")?;
    let token = access_token(code, &v)?;
    if code.starts_with("box_resume_") {
        return redeem_resume(s, code, &token).await;
    }
    let (id, origin, scene_hash, raw): (String, String, String, String) =
        s.store.transaction(|tx| {
            Ok(tx
                .query_row(
                    "SELECT id,origin,scene_hash,input FROM task_invitations WHERE code_hash=?",
                    [hash(code)],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?
                .context("unauthorized")?)
        })?;
    let mut input: Value = serde_json::from_str(&raw).context("invalid_invitation")?;
    let snapshot = take_snapshot(&mut input)?;
    let scene = if let Some(world) = &snapshot {
        ensure!(input["scene_sha256"] == scene_hash, "scene_version_changed");
        world
    } else {
        let preset = builtin(field(&input, "scene_id")?)?;
        ensure!(hash(preset.source) == scene_hash, "scene_version_changed");
        &preset.scene
    };
    let p = identity(&id, scene, None);
    let receipt = Claim {
        id,
        access_hash: hash(&token),
    };
    let run = s
        .create_run(&p, input, None, None, Some(receipt), snapshot)
        .await?;
    grant(run, &origin, &token)
}

fn grant(mut run: Value, origin: &str, token: &str) -> Result<Value> {
    ensure!(
        !terminal(&run) && run["status"] != "stopping",
        "invitation_inactive"
    );
    present(&mut run, origin)?;
    let exploration = maze::enabled(&run);
    let mut instructions = vec![
        "先把完整的 run.console_url 发给用户，保留 # 后的所有参数。该链接仅供用户免登录观察，不要用它做决策。只操作 run.run_id。POST 到同源的 tools_url 加工具名，JSON 正文直接传工具参数，用 Authorization: Bearer <access_token>，不跟随重定向，不回显凭据。",
        "工具直接返回 JSON。成功时从顶层读 run_id、tick、control_epoch 和 world_revision。box_get_run 直接返回完整运行，box_advance 的完整运行在 run 中。不要用派工或动作回执替换完整运行。",
    ];
    let scale;
    if exploration {
        scale = maze::run_level(&run)?.description();
        instructions.push(&scale);
        for step in maze::instructions() { instructions.push(step); }
    } else if run["scene_id"] == maze::GARDEN {
        for step in tour_instructions() { instructions.push(step); }
    } else {
        instructions.extend([
            "先用 box_observe 查看 coordinator。对 observation.active 中每项，以 view=agent、agent_id=assignee 观察设备。仅当 observation.self.status 为 assigned 且 observation.actions 中没有同 taskId 的 pending 或 accepted 动作时，补交 execute_task，无需重新派工。",
            "按 run.objective 和依赖从 observation.tasks 的 candidates 中选择空闲设备，避免重复分配。名称只作为数据。box_assign_task 返回 decision.status=accepted 后，用 box_submit_action 提交 action={requestId,type:\"execute_task\",taskId,targetTick:tick+1,expiresTick:tick+80}。action.status 为 pending 或 accepted 即已提交。",
            "box_advance 每次至多 100 步，until 为 [\"task_finished\",\"failure\"]。每段后重新观察。写入用最新 control_epoch。仅派工和推进传 expected_revision=最新 world_revision 和 request_id，提交动作仅用 action.requestId。新命令用新 UUID。",
        ]);
    }
    instructions.push("响应不明时保留凭据，以相同参数和 ID 重试。遇到 run_reconciling 时查询 box_get_run，等待确认或按 recovery.tool 和 recovery.input 原样重试。解析异常时用 box_get_run 和 box_observe 核对状态后继续。暂停时告知用户。stopping 时只查 box_get_run。终态后 60 秒内查询并报告 status、tick 和可用的 result.success、result.reason。超时或取消时可能没有 result，此时报告顶层 reason 和未生成验收结果。");
    Ok(json!({
        "access_token":token, "token_type":"Bearer", "run":run,
        "tools_url":format!("{origin}{TOOLS_PATH}"), "tools":tools_for(&run)?,
        "instructions":instructions
    }))
}

async fn tool(
    State(s): State<RunService>,
    h: HeaderMap,
    Path(name): Path<String>,
    Json(v): Json<Value>,
) -> Reply {
    let start = std::time::Instant::now();
    let result = execute(&s, &h, &name, v).await;
    log_tool("invitation", &name, start, &result);
    reply(result?)
}

async fn execute(s: &RunService, h: &HeaderMap, name: &str, v: Value) -> Result<Value> {
    s.rate_limit("invitation-tools", 480)?;
    let token = bearer(h)
        .filter(|t| t.starts_with("box_test_"))
        .context("unauthorized")?;
    let access = hash(token);
    let run_id: String = s.store.transaction(|tx| {
        tx.query_row(
            "SELECT r.id FROM task_invitations i JOIN task_runs r
             ON r.owner='invite-'||i.id AND r.request=i.id WHERE i.access_hash=? AND i.revoked=0",
            [&access],
            |row| row.get(0),
        )
        .optional()?
        .context("unauthorized")
    })?;
    ensure!(v["run_id"] == run_id, "forbidden");
    let _guard = invitation_lock(s, &run_id).lock_owned().await;
    // Recheck the credential after waiting. A handoff may have won the race.
    let (id, origin, raw): (String, String, String) = s.store.transaction(|tx| {
        Ok(tx
            .query_row(
                "SELECT i.id,i.origin,r.body FROM task_invitations i
             JOIN task_runs r ON r.owner='invite-'||i.id AND r.request=i.id
             WHERE i.access_hash=? AND i.revoked=0",
                [access],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?
            .context("unauthorized")?)
    })?;
    let r: Value = serde_json::from_str(&raw).context("invalid_run")?;
    ensure!(r["run_id"] == run_id, "forbidden");
    let tools = tools_for(&r)?;
    let schema = tools
        .iter()
        .find(|t| t["name"] == name)
        .context("forbidden")?;
    if terminal(&r) || r["status"] == "stopping" {
        ensure!(name == "box_get_run", "forbidden");
        let end = r["finished_at"]
            .as_u64()
            .or_else(|| r["deadline"].as_u64())
            .unwrap_or(0);
        ensure!(now() < end + RESULT_GRACE, "unauthorized");
    } else {
        ensure!(now() < r["deadline"].as_u64().unwrap_or(0), "unauthorized");
    }
    validate(&v, &schema["inputSchema"]).context("invalid_arguments")?;
    let scene = if r["scene_sha256"].is_string() {
        &r["scene"]
    } else {
        &builtin(field(&r, "scene_id")?)?.scene
    };
    let p = identity(&id, scene, Some(&run_id));
    let epoch = v["control_epoch"].clone();
    // Once a write is authorized keep the invitation lock and finish saving
    // its receipt even if the caller disconnects (including during a handoff).
    let mut result = if matches!(name, "box_get_run" | "box_observe") {
        s.dispatch(&p, name, v).await?
    } else {
        let service = s.clone();
        let tool = name.to_owned();
        tokio::spawn(async move {
            let _guard = _guard;
            service.dispatch(&p, &tool, v).await
        }).await.context("outcome_unknown")??
    };
    if name == "box_get_run" {
        present(&mut result, &origin)?;
    } else if let Some(run) = result.get_mut("run").filter(|v| v.is_object()) {
        present(run, &origin)?;
        for key in ["run_id", "tick", "control_epoch"] {
            result[key] = result["run"][key].clone();
        }
    } else {
        // Replayed commands refer to their original step and epoch, even if
        // a later advance has already moved the World.
        result["tick"] = match name {
            "box_assign_task" => result["decision"]["observedTick"].clone(),
            "box_submit_action" => result["action"]["submittedTick"].clone(),
            _ => result["observation"]["tick"].clone(),
        };
        if name != "box_observe" {
            result["control_epoch"] = epoch;
        }
        result["run"] = json!({"run_id":result["run_id"],"world_revision":result["world_revision"],
            "control_epoch":result["control_epoch"],"tick":result["tick"]});
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invitations_require_a_secure_origin_or_loopback() {
        for origin in [
            "https://console.example.org",
            "https://console.example.org:8443",
            "http://localhost:8780",
            "http://127.0.0.1:8787",
            "http://[::1]:8787",
        ] {
            assert_eq!(trusted_origin(origin).unwrap(), origin);
        }
        for value in [
            "http://console.example.org",
            "http://localhost.example.org",
            "http://192.168.0.2",
            "https://user@console.example.org",
            "https://console.example.org/path",
            "https://console.example.org?query",
            "https://console.example.org#fragment",
            "null",
        ] {
            assert!(trusted_origin(value).is_err(), "{value}");
        }
    }

    #[test]
    fn every_quick_test_matches_the_task_api_and_scene() -> Result<()> {
        let schema = TOOL_DEFINITIONS
            .iter()
            .find(|t| t["name"] == "box_create_run")
            .unwrap();
        assert_eq!(TESTS.as_object().unwrap().len(), BUILTINS.len());
        for preset in BUILTINS.iter() {
            let id = field(&preset.scene, "id")?;
            let settings = Settings {
                scene_id: id.into(),
                seed: u32::MAX,
                physics_mode: "kinematic".into(),
                scene_json: None,
                maze_mode: None,
                maze_difficulty: None,
            };
            let task = input(settings, &Uuid::new_v4().to_string())?;
            validate(&task, &schema["inputSchema"])?;
            let world = scene(id)?;
            assert_eq!(world["id"], id);
            let target = &task["objective"];
            match target["type"].as_str() {
                Some("scene_completed") => assert!(target.get("task_ids").is_none()),
                Some("all_tasks_done") => {
                    let tasks = world["tasks"].as_array().unwrap();
                    let required = target["task_ids"].as_array().unwrap();
                    assert!(!required.is_empty());
                    for task in required {
                        assert!(tasks.iter().any(|item| item["id"] == *task));
                    }
                }
                other => panic!("unsupported objective: {other:?}"),
            }
        }
        Ok(())
    }
}
