//! Fixed evaluation manifests over authoritative task runs. Model identity and usage are declared.
use super::*;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::Serialize;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CandidateInput {
    integration_id: String,
    agent_name: String,
    agent_version: String,
    provider: String,
    model: String,
    model_version: String,
    #[serde(default = "empty_settings")]
    settings: Value,
}
fn empty_settings() -> Value {
    json!({})
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct BatchInput {
    request_id: String,
    name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    suite_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    evaluation_release_id: Option<String>,
    candidate_ids: Vec<String>,
    #[serde(default = "one")]
    repetitions: u64,
}
fn one() -> u64 {
    1
}

fn text_field(s: &str) -> Result<()> {
    ensure!(
        !s.trim().is_empty() && s.len() <= 160 && !s.chars().any(char::is_control),
        "invalid_evaluation_field"
    );
    Ok(())
}
fn read(tx: &Transaction<'_>, table: &str, id: &str) -> Result<Value> {
    let body: Option<String> = tx
        .query_row(&format!("SELECT body FROM {table} WHERE id=?"), [id], |r| {
            r.get(0)
        })
        .optional()?;
    Ok(serde_json::from_str(
        &body.context("evaluation_not_found")?,
    )?)
}
fn all(tx: &Transaction<'_>, table: &str) -> Result<Vec<Value>> {
    select(tx, &format!("SELECT body FROM {table} ORDER BY rowid DESC"), [])
}

fn select(tx: &Transaction<'_>, sql: &str, params: impl rusqlite::Params) -> Result<Vec<Value>> {
    let mut q = tx.prepare_cached(sql)?;
    let rows = q.query_map(params, |r| r.get::<_, String>(0))?;
    rows.map(|r| Ok(serde_json::from_str(&r?)?)).collect()
}

static SUITES: LazyLock<Vec<Value>> = LazyLock::new(|| {
    let common = json!({"physics_mode":"kinematic","execution_mode":"agent","dispatch_mode":"external","max_ticks":3000,"max_wall_seconds":1800,"idle_timeout_seconds":300,"speed":5});
    let definitions = [
        (
            "park-chain-v1",
            "园区任务链",
            PARK_SCENE,
            json!({"type":"scene_completed","instruction":"完成园区任务链，并提交维修与复核证据"}),
            json!([42, 43, 44]),
            common.clone(),
        ),
        (
            "park-contention-v1",
            "资源竞争 · 主设备恢复",
            CONTENTION_SCENE,
            json!({"type":"all_tasks_done","task_ids":["verify"],"instruction":"在备件竞争中优先恢复主设备，并完成独立复核"}),
            json!([42, 43, 44]),
            common.clone(),
        ),
        (
            "transport-interruption-v1",
            "运输中断恢复",
            PARK_SCENE,
            json!({"type":"scene_completed","instruction":"完成园区任务链，应对固定运输设备故障并完成恢复"}),
            json!([42]),
            {
                let mut c = common.clone();
                c["max_ticks"] = TRANSPORT_EXPERIMENT["max_ticks"].clone();
                c["experiment"] = json!({"id":"transport-interruption-v1","controller":"external"});
                c
            },
        ),
        (
            "transport-interruption-v2",
            "运输中断恢复 · 多种子",
            PARK_SCENE,
            json!({"type":"scene_completed","instruction":"第 50 步前派出运输车，承运车故障后重新派车，完成维修与复核"}),
            TRANSPORT_MULTI["seeds"].clone(),
            {
                let mut c = common;
                c["max_ticks"] = TRANSPORT_MULTI["max_ticks"].clone();
                c["experiment"] = json!({"id":TRANSPORT_MULTI["id"],"controller":"external"});
                c
            },
        ),
    ];
    let evaluator = hash(concat!(include_str!("task_runs.rs"), include_str!("leaderboard.rs")));
    definitions.into_iter().map(|(id, name, scene_id, objective, seeds, config)| {
        let mut suite = json!({"id":id,"name":name,"scene_id":scene_id,"objective":objective,"seeds":seeds,"config":config,
            "scene_sha256":hash(&scene(scene_id).expect("embedded scene").to_string()),
            "scoring_version":"acceptance-v1","evaluator_sha256":evaluator});
        if suite["id"] == TRANSPORT_MULTI["id"] {
            suite["intervention"] = TRANSPORT_MULTI.clone();
        }
        suite["digest"] = json!(hash(&suite.to_string())); suite
    }).collect()
});

fn route_suite(name: &str, route: &Value) -> Result<Value> {
    let mut suite = SUITES
        .iter()
        .find(|v| v["id"] == TRANSPORT_MULTI["id"])
        .cloned()
        .context("suite_not_found")?;
    suite["name"] = json!(name);
    suite["config"]["transport_route"] = route.clone();
    suite["scene_sha256"] = json!(hash(&run_scene(PARK_SCENE, &suite["config"])?.to_string()));
    // The template digest is part of the immutable version, including its evaluator.
    let digest = hash(&suite.to_string());
    suite["id"] = json!(format!("transport-route-{}", &digest[..24]));
    suite["digest"] = json!(digest);
    Ok(suite)
}

fn available(suite: &Value) -> bool {
    if let Some(route) = suite["config"].get("transport_route") {
        return route_suite(suite["name"].as_str().unwrap_or_default(), route)
            .is_ok_and(|current| current == *suite);
    }
    SUITES.iter().any(|v| v["digest"] == suite["digest"])
}

fn catalog(s: &RunService) -> Result<Vec<Value>> {
    let mut list = SUITES.clone();
    let versions = s.store.transaction(|tx| all(tx, "evaluation_suites"))?;
    list.extend(versions);
    Ok(list)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Publication {
    name: String,
    scene: Value,
}

async fn publish_suite(
    State(s): State<RunService>,
    h: HeaderMap,
    Json(input): Json<Publication>,
) -> ApiResult {
    operator(&s, &h)?;
    let name = input.name.trim();
    text_field(name)?;
    // World checks the compiled scene, never accepts free-form agent settings or scripts.
    let validation = s
        .world(
            "POST",
            "/scene-diagnostics",
            None,
            Some(json!({"scene":input.scene,"transportRoute":true})),
        )
        .await?;
    if validation["transportValidated"] != true {
        return Err(anyhow!("transport_validation_unavailable").into());
    }
    let suite = route_suite(name, &input.scene["resource"])?;
    if run_scene(PARK_SCENE, &suite["config"])? != input.scene {
        return Err(anyhow!("invalid_transport_template").into());
    }
    let saved = s.store.transaction(|tx| {
        let id = field(&suite, "id")?;
        tx.execute(
            "INSERT OR IGNORE INTO evaluation_suites VALUES(?,?)",
            params![id, suite.to_string()],
        )?;
        let saved = read(tx, "evaluation_suites", id)?;
        ensure!(saved == suite, "suite_version_conflict");
        Ok(saved)
    })?;
    Ok(Json(saved))
}

fn candidate(s: &RunService, id: &str) -> Result<Value> {
    s.store
        .transaction(|tx| read(tx, "evaluation_candidates", id))
}
fn trial(s: &RunService, p: &Principal, id: &str) -> Result<(Value, Value)> {
    let t = s
        .store
        .transaction(|tx| read(tx, "evaluation_trials", id))?;
    let c = candidate(s, field(&t, "candidate_id")?)?;
    ensure!(p.operator || c["integration_id"] == p.id, "forbidden");
    Ok((t, c))
}
pub(super) fn runtime_digest(run: &Value) -> Option<String> {
    let mut runtime = run["recording_context"]["runtime"].clone();
    let fields = runtime.as_object_mut()?;
    if fields.get("sourceSha256")?.as_object()?.is_empty() {
        return None;
    }
    fields.remove("instanceId");
    Some(hash(&runtime.to_string()))
}
fn current_run(tx: &Transaction<'_>, t: &Value) -> Result<Value> {
    let mut query = tx.prepare_cached(
        "SELECT body FROM task_runs WHERE json_extract(body,'$.evaluation.trial_id')=?1
         AND json_extract(body,'$.evaluation.attempt')=?2",
    )?;
    let attempt = t["attempt"].as_u64().context("invalid_evaluation_attempt")?;
    let raw: Option<String> = query
        .query_row(params![field(t, "id")?, attempt], |row| row.get(0))
        .optional()?;
    Ok(serde_json::from_str(
        &raw.context("evaluation_not_finished")?,
    )?)
}
fn infrastructure_reason(r: &Value) -> bool {
    if evaluations::custom(r) {
        return r["result"]["verdict"] == "invalid_platform"
            && matches!(
                r["reason"].as_str(),
                Some(
                    "world_session_lost"
                        | "session_limit"
                        | "world_step_failed"
                        | "journal_write_failed"
                        | "evaluation_runtime_mismatch"
                        | "evaluation_runtime_unavailable"
                        | "evaluation_receipt_missing"
                        | "evaluation_frame_gap"
                        | "evaluation_completion_missing"
                        | "evaluation_work_missing"
                        | "evaluation_position_missing"
                        | "evaluation_action_mismatch"
                        | "evaluation_assignment_mismatch"
                )
            );
    }
    matches!(
        r["reason"].as_str(),
        Some(
            "world_session_lost"
                | "session_limit"
                | "evaluation_runtime_mismatch"
                | "evaluation_runtime_unavailable"
        )
    )
}
fn measured_trial(
    mut out: Value,
    r: &Value,
    usage: Value,
    execution: Value,
    calls: u64,
    failures: u64,
) -> Value {
    if r.is_null() {
        out["status"] = json!("pending");
        return out;
    }
    let finished = terminal(r);
    let invalid = finished && infrastructure_reason(r);
    let conditions = r["conditions"].as_array();
    let complete = conditions.map(|v| v.iter().filter(|c| c["done"] == true).count());
    out["status"] = json!(if invalid {
        "infrastructure_error"
    } else if finished {
        r["status"].as_str().unwrap()
    } else {
        "running"
    });
    out["run_id"] = r["run_id"].clone();
    out["success"] =
        json!(finished && !invalid && r["status"] == "completed" && r["result"]["success"] == true);
    out["tick"] = r["tick"].clone();
    out["reason"] = r
        .get("reason")
        .filter(|v| v.is_string())
        .or_else(|| r["result"].get("reason").filter(|v| v.is_string()))
        .cloned()
        .unwrap_or_else(|| {
            if finished {
                r["status"].clone()
            } else {
                Value::Null
            }
        });
    out["elapsed_seconds"] = r["finished_at"]
        .as_u64()
        .zip(r["created_at"].as_u64())
        .map(|(b, a)| json!(b.saturating_sub(a)))
        .unwrap_or(Value::Null);
    out["task_completed"] = json!(complete);
    out["task_total"] = json!(conditions.map(Vec::len));
    out["tool_calls"] = if r["event_cursor"].as_u64().unwrap_or(0) >= MAX_RUN_EVENTS {
        Value::Null
    } else {
        json!(calls)
    };
    out["tool_failures"] = json!(failures);
    out["archive_status"] = r["archive_status"].clone();
    out["archive_start"] = r["archive_start"].clone();
    out["runtime_digest"] = json!(runtime_digest(r));
    out["usage"] = usage;
    out["experiment_score"] = r["experiment_score"].clone();
    out["execution_report"] = execution;
    if evaluations::custom(r) && finished {
        out["elapsed_seconds"] = r["assessment"]["started_at_ms"]
            .as_u64()
            .zip(r["assessment"]["stopped_at_ms"].as_u64())
            .map_or(Value::Null, |(start, stop)| {
                json!(stop.saturating_sub(start) as f64 / 1000.0)
            });
        out["lifecycle"] = r["status"].clone();
        out["verdict"] = r["result"]["verdict"].clone();
        out["retryable"] = json!(invalid && evaluations::compatible(r));
        out["reason"] = r["result"]["reason"].clone();
        out["stop_reason"] = r["result"]["stop_reason"].clone();
        out["success"] = json!(out["verdict"] == "pass");
        out["status"] = match out["verdict"].as_str() {
            Some("invalid_platform") => json!("infrastructure_error"),
            Some("invalid_case") => json!("invalid_case"),
            Some("fail") => json!("failed"),
            _ => r["status"].clone(),
        };
        out["conditions"] = r["conditions"].clone();
        out["evidence_status"] = json!(if r["assessment"]["progress"]["revision"].is_number()
            && r["result"]["version"].is_string()
            && r["result"]["conditions"] == r["conditions"]
            && conditions.is_some_and(|c| !c.is_empty())
        {
            "recorded"
        } else {
            "missing"
        });
        let choice = &r["assessment"]["progress"]["choice"];
        if r["assessment"]["draft"]["decision"].is_object() {
            let met = |code: &str| {
                conditions.is_some_and(|checks| {
                    checks
                        .iter()
                        .any(|c| c["code"] == code && c["done"] == true)
                })
            };
            out["decision_reached"] = json!(choice.is_object());
            out["decided"] = json!(choice["selected"].is_string());
            out["correct_choice"] = json!(met("first_choice"));
            out["execution_completed"] = json!(met("execution"));
        }
        out["response_ms"] = r["result"]["response_ms"].clone();
        out["overlap_ticks"] = r["assessment"]["progress"]["overlap_ticks"].clone();
    }
    out
}

// Select the page before joining measurements. Every read uses one SQLite
// snapshot, including usage, event counts and the current retry attempt.
#[derive(Default)]
struct TrialQuery<'a> {
    with_trace: bool,
    batch: Option<&'a str>,
    candidate: Option<&'a str>,
    owner: Option<&'a str>,
    cursor: Option<u64>,
    limit: Option<usize>,
}

fn measured_trials(
    tx: &Transaction<'_>,
    query: TrialQuery<'_>,
) -> Result<(Vec<Value>, Option<i64>)> {
    // Omit unused predicates so SQLite can seek by batch or candidate.
    let mut filters = vec!["t.rowid < ?1"];
    if query.batch.is_some() {
        filters.push("t.batch = ?2");
    }
    if query.candidate.is_some() {
        filters.push("t.candidate = ?3");
    }
    if query.owner.is_some() {
        filters.push("t.candidate IN (SELECT id FROM evaluation_candidates WHERE json_extract(body,'$.integration_id') = ?4)");
    }
    // Unary + strips the TEXT affinity of p.id so the expression index on
    // json_extract can seek by both trial and attempt instead of scanning runs.
    let sql = format!(
        "WITH page AS MATERIALIZED (
            SELECT t.rowid AS seq,t.id,t.body,json_extract(t.body,'$.attempt') AS attempt
            FROM evaluation_trials t WHERE {}
            ORDER BY t.rowid DESC LIMIT ?5
         ), selected AS MATERIALIZED (
            SELECT p.*,r.id AS run_id,r.body AS run_body
            FROM page p LEFT JOIN task_runs r
              ON json_extract(r.body,'$.evaluation.trial_id')=+p.id
             AND json_extract(r.body,'$.evaluation.attempt')=p.attempt
         ), counts AS (
            SELECT run,SUM(json_extract(body,'$.kind')='tool.started') AS calls,
                   SUM(json_extract(body,'$.kind')='tool.failed') AS failures
            FROM run_events WHERE run IN (SELECT run_id FROM selected) GROUP BY run
         )
         SELECT s.seq,s.body,s.run_body,u.body,e.body,COALESCE(c.calls,0),COALESCE(c.failures,0)
         FROM selected s
         LEFT JOIN counts c ON c.run=s.run_id
         LEFT JOIN evaluation_usage u ON u.trial=s.id AND json_extract(u.body,'$.attempt')=s.attempt
         LEFT JOIN evaluation_execution_reports e ON e.trial=s.id AND e.attempt=s.attempt
            AND json_extract(e.body,'$.run_id')=s.run_id
         ORDER BY s.seq DESC",
        filters.join(" AND ")
    );
    let mut stmt = tx.prepare_cached(&sql)?;
    let mut rows = stmt.query(params![
        query.cursor.unwrap_or(i64::MAX as u64),
        query.batch,
        query.candidate,
        query.owner,
        query.limit.map_or(-1, |n| n as i64 + 1)
    ])?;
    let mut trials = Vec::new();
    let mut last = None;
    while let Some(row) = rows.next()? {
        if query.limit == Some(trials.len()) {
            return Ok((trials, last));
        }
        last = Some(row.get(0)?);
        let value = |i: usize| -> Result<Value> {
            let raw: Option<String> = row.get(i)?;
            Ok(match raw {
                Some(raw) => serde_json::from_str(&raw)?,
                None => Value::Null,
            })
        };
        let run = value(2)?;
        let mut trial = measured_trial(
            value(1)?,
            &run,
            value(3)?,
            value(4)?,
            row.get(5)?,
            row.get(6)?,
        );
        if query.with_trace && trial["evidence_status"] == "recorded" {
            trial["trace"] = evaluations::trace(&run["assessment"]["progress"]);
        }
        trials.push(trial);
    }
    Ok((trials, None))
}

pub(super) fn work(s: &RunService, p: &Principal, input: &Value) -> Result<Value> {
    ensure!(!p.operator, "integration_token_required");
    let candidate = input["candidate_id"].as_str();
    let query = TrialQuery {
        with_trace: false,
        batch: input["batch_id"].as_str(),
        candidate,
        owner: candidate.is_none().then_some(p.id.as_str()),
        cursor: input["cursor"].as_u64(),
        limit: Some(input["limit"].as_u64().unwrap_or(100) as usize),
    };
    let (candidates, trials, next_cursor) = s.store.transaction(|tx| {
        let sql = if candidate.is_some() {
            "SELECT body FROM evaluation_candidates WHERE json_extract(body,'$.integration_id')=?1 AND id=?2"
        } else {
            "SELECT body FROM evaluation_candidates WHERE json_extract(body,'$.integration_id')=?1 ORDER BY rowid DESC"
        };
        let filters = std::iter::once(p.id.as_str()).chain(candidate);
        let candidates = select(tx, sql, rusqlite::params_from_iter(filters))?;
        if candidates.is_empty() {
            return Ok((candidates, Vec::new(), None));
        }
        let (trials, cursor) = measured_trials(tx, query)?;
        Ok((candidates, trials, cursor))
    })?;
    let trials = trials
        .iter()
        .map(evaluations::public_trial)
        .collect::<Vec<_>>();
    Ok(
        json!({"trials":trials,"candidates":candidates,"next_cursor":next_cursor,
        "workflow":"Follow next_cursor before starting pending trials. Resume running trials first. Platform failures require an administrator retry."}),
    )
}

pub(super) async fn start(
    s: &RunService,
    p: &Principal,
    id: &str,
    protocol: Option<&str>,
) -> Result<Value> {
    ensure!(!p.operator, "integration_token_required");
    let (t, c) = trial(s, p, id)?;
    let b = s
        .store
        .transaction(|tx| read(tx, "evaluation_batches", field(&t, "batch_id")?))?;
    let suite = &b["suite"];
    let exam = if evaluations::private_suite(suite) {
        ensure!(
            protocol == Some(evaluations::PROTOCOL)
                && c["settings"]["evaluation_protocol"] == evaluations::PROTOCOL,
            "evaluation_protocol_required"
        );
        if !evaluations::access(s)?.claim {
            ensure!(
                s.store.transaction(|tx| current_run(tx, &t)).is_ok(),
                "evaluation_claims_disabled"
            );
        }
        let private = evaluations::load_release(s, field(suite, "id")?)?;
        ensure!(
            evaluations::manifest(&private) == *suite,
            "evaluation_version_unavailable"
        );
        Some((private, evaluations::case_fields(&t)))
    } else {
        ensure!(available(suite), "suite_version_unavailable");
        None
    };
    let mut config = suite["config"].clone();
    config["seed"] = t["seed"].clone();
    let input = json!({"request_id":format!("eval-{}-{}",id,t["attempt"]),"scene_id":suite["scene_id"],"objective":suite["objective"],"config":config});
    let mark = json!({"trial_id":id,"batch_id":b["id"],"candidate_id":c["id"],"attempt":t["attempt"],"suite_digest":suite["digest"]});
    // The mark and run are inserted in the same transaction. A lost response or restart cannot orphan a run.
    let run = s
        .create_with_evaluation(p, input, Some(mark), exam.as_ref().map(|(a, b)| (a, b)))
        .await?;
    let run = s.store.run(field(&run, "run_id")?)?;
    if !terminal(&run) && run["status"] != "stopping" {
        if let Some(digest) = runtime_digest(&run) {
            let compatible = s.store.transaction(|tx| {
                let mut latest = read(tx, "evaluation_batches", field(&b, "id")?)?;
                if latest["runtime_digest"].is_null() {
                    latest["runtime_digest"] = json!(digest);
                    tx.execute(
                        "UPDATE evaluation_batches SET body=? WHERE id=?",
                        params![latest.to_string(), field(&b, "id")?],
                    )?;
                }
                Ok(latest["runtime_digest"] == digest)
            })?;
            if !compatible {
                s.stop(
                    field(&run, "run_id")?,
                    "failed",
                    "evaluation_runtime_mismatch",
                )?;
            }
        } else {
            s.stop(
                field(&run, "run_id")?,
                "failed",
                "evaluation_runtime_unavailable",
            )?;
        }
    }
    Ok(s.summary(&s.store.run(field(&run, "run_id")?)?))
}

pub(super) fn usage(s: &RunService, p: &Principal, input: Value) -> Result<Value> {
    ensure!(!p.operator, "integration_token_required");
    s.store.transaction(|tx| {
        let t = read(tx, "evaluation_trials", field(&input, "trial_id")?)?;
        let candidate = read(tx, "evaluation_candidates", field(&t, "candidate_id")?)?;
        ensure!(candidate["integration_id"] == p.id, "forbidden");
        // Old clients omit both fields. Updated workers bind every replay to
        // an exact attempt and run in the same transaction as the write.
        let guarded = input.get("attempt").is_some() || input.get("run_id").is_some();
        ensure!(!guarded || input["attempt"] == t["attempt"], "evaluation_attempt_conflict");
        let run = current_run(tx, &t)?;
        ensure!(!guarded || input["run_id"] == run["run_id"], "evaluation_run_conflict");
        ensure!(terminal(&run), "evaluation_not_finished");
        let body = json!({"attempt":t["attempt"],"input_tokens":input["input_tokens"],"output_tokens":input["output_tokens"],"cost_usd":input.get("cost_usd"),"source":"client_reported"});
        let old: Option<String> = tx
            .query_row(
                "SELECT body FROM evaluation_usage WHERE trial=?",
                [field(&t, "id")?],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(old) = old {
            ensure!(
                serde_json::from_str::<Value>(&old)? == body,
                "usage_already_reported"
            );
        } else {
            tx.execute(
                "INSERT INTO evaluation_usage VALUES(?,?)",
                params![field(&t, "id")?, body.to_string()],
            )?;
        }
        Ok(body)
    })
}

fn average(rows: &[&Value], key: &str) -> Value {
    let nums = rows
        .iter()
        .filter_map(|r| r[key].as_f64())
        .collect::<Vec<_>>();
    if nums.len() != rows.len() || nums.is_empty() {
        Value::Null
    } else {
        json!(nums.iter().sum::<f64>() / nums.len() as f64)
    }
}

const SCORE_KEYS: [&str; 5] = ["acceptance", "completion", "elapsed", "ticks", "tools"];
const TOOL_REFERENCE: f64 = 50.0;
fn points(value: f64) -> Value {
    json!((value * 100.0).round() / 100.0)
}
fn finish_score(mut score: Value) -> Value {
    let values = SCORE_KEYS
        .iter()
        .map(|key| score[*key].as_f64())
        .collect::<Option<Vec<_>>>();
    score["total"] = values
        .map(|v| points(v.iter().sum()))
        .unwrap_or(Value::Null);
    score
}
fn scoring_policy(suite: &Value) -> Value {
    json!({"version":"composite-v2","max_score":100,"wall_budget_seconds":suite["config"]["max_wall_seconds"],"tick_budget":suite["config"]["max_ticks"],"tool_reference_calls":TOOL_REFERENCE,
        "formula":"总分 = 验收分 + 完成度分 + 耗时分 + 步数分 + 工具分",
        "components":[
            {"key":"acceptance","label":"验收","weight":60,"formula":"60 × S"},
            {"key":"completion","label":"任务完成度","weight":10,"formula":"10 × P"},
            {"key":"elapsed","label":"耗时效率","weight":15,"formula":"15 × S × max(0, 1 − t / T)"},
            {"key":"ticks","label":"仿真效率","weight":10,"formula":"10 × S × max(0, 1 − k / K)"},
            {"key":"tools","label":"工具效率","weight":5,"formula":"5 × S / (1 + c / 50)"}],
        "definitions":"S 为服务端验收结果（通过 1，否则 0）；P 为已完成验收条件数 / 条件总数，通过时为 1；t 为耗时秒数（含归档），k 为仿真步数，c 为工具调用次数。T、K 使用本批次固定预算，50 为固定工具调用参考值。",
        "aggregation":"每次运行的分项保留两位小数；组合分项取全部计划运行的均值并保留两位，总分为五项之和。效率分仅奖励通过的运行。总分相同并列；批次全部完成、环境一致且评分指标完整后正式排名。",
        "usage_policy":"Token 和费用仅展示，不参与评分：用量由 Agent 申报，且并非全部模型均能完整采集；缺失数据不视为免费或零消耗。"})
}
fn trial_score(trial: &Value, suite: &Value) -> Value {
    let mut score =
        json!({"acceptance":null,"completion":null,"elapsed":null,"ticks":null,"tools":null});
    if !matches!(
        trial["status"].as_str(),
        Some("completed" | "failed" | "timeout" | "cancelled")
    ) {
        return finish_score(score);
    }
    let success = trial["success"] == true;
    score["acceptance"] = points(if success { 60.0 } else { 0.0 });
    score["completion"] = if success {
        points(10.0)
    } else {
        trial["task_completed"]
            .as_f64()
            .zip(trial["task_total"].as_f64())
            .map(|(done, total)| {
                points(
                    10.0 * if total > 0.0 {
                        (done / total).clamp(0.0, 1.0)
                    } else {
                        0.0
                    },
                )
            })
            .unwrap_or(Value::Null)
    };
    for (key, metric, budget, weight) in [
        ("elapsed", "elapsed_seconds", "max_wall_seconds", 15.0),
        ("ticks", "tick", "max_ticks", 10.0),
    ] {
        score[key] = if !success {
            points(0.0)
        } else {
            trial[metric]
                .as_f64()
                .zip(suite["config"][budget].as_f64())
                .filter(|(v, b)| *v >= 0.0 && *b > 0.0)
                .map(|(v, b)| points(weight * (1.0 - v / b).clamp(0.0, 1.0)))
                .unwrap_or(Value::Null)
        };
    }
    score["tools"] = if !success {
        points(0.0)
    } else {
        trial["tool_calls"]
            .as_f64()
            .filter(|v| *v >= 0.0)
            .map(|calls| points(5.0 / (1.0 + calls / TOOL_REFERENCE)))
            .unwrap_or(Value::Null)
    };
    finish_score(score)
}
fn combined_score(trials: &[&Value]) -> Value {
    let scores = trials.iter().map(|t| &t["score"]).collect::<Vec<_>>();
    let mut out = json!({});
    for key in SCORE_KEYS {
        out[key] = average(&scores, key)
            .as_f64()
            .map(points)
            .unwrap_or(Value::Null);
    }
    finish_score(out)
}
fn board(s: &RunService, id: &str) -> Result<Value> {
    let (batch, candidates, trials, blocked) = s.store.transaction(|tx| {
        let b = read(tx, "evaluation_batches", id)?;
        let c = b["candidate_ids"]
            .as_array()
            .context("invalid_evaluation")?
            .iter()
            .map(|v| {
                read(
                    tx,
                    "evaluation_candidates",
                    v.as_str().context("invalid_evaluation")?,
                )
            })
            .collect::<Result<Vec<_>>>()?;
        let (rows, _) = measured_trials(
            tx,
            TrialQuery {
                batch: Some(id),
                with_trace: evaluations::private_suite(&b["suite"]),
                ..Default::default()
            },
        )?;
        let blocked = evaluations::private_suite(&b["suite"])
            && Store::evaluation_blocked(tx, field(&b["suite"], "id")?)?;
        Ok((b, c, rows, blocked))
    })?;
    let mut rows = trials;
    if evaluations::private_suite(&batch["suite"]) {
        ensure!(
            evaluations::access(s)?.reports,
            "evaluation_reports_disabled"
        );
        return Ok(evaluations::board(batch, candidates, rows, blocked));
    }
    for row in &mut rows {
        row["score"] = trial_score(row, &batch["suite"]);
    }
    let finalized = |t: &&Value| {
        matches!(
            t["status"].as_str(),
            Some("completed" | "failed" | "timeout" | "cancelled")
        )
    };
    let complete = rows.iter().all(|t| finalized(&t));
    let runtime_valid = rows
        .iter()
        .filter(|t| finalized(t))
        .all(|t| !t["runtime_digest"].is_null() && t["runtime_digest"] == batch["runtime_digest"]);
    let mut entries = candidates.iter().map(|c| {
        let own = rows.iter().filter(|t| t["candidate_id"] == c["id"]).collect::<Vec<_>>();
        let final_rows = own.iter().copied().filter(finalized).collect::<Vec<_>>();
        let successful = final_rows.iter().copied().filter(|t| t["success"] == true).collect::<Vec<_>>();
        let usage_rows = final_rows.iter().filter(|t| t["usage"].is_object()).count();
        let usage_sum = |key: &str| {
            if final_rows.is_empty() || usage_rows != final_rows.len() || final_rows.iter().any(|t| !t["usage"][key].is_number()) { Value::Null }
            else { json!(final_rows.iter().map(|t| t["usage"][key].as_f64().unwrap()).sum::<f64>()) }
        };
        let incompatible = !own.is_empty() && own.iter().all(|t| t["execution_report"]["outcome"]=="unsupported_protocol");
        json!({"candidate":c,"execution_issue":if incompatible{json!("unsupported_protocol")}else{Value::Null},"score":combined_score(&own),"expected":own.len(),"finished":final_rows.len(),"successful":successful.len(),
            "success_rate":successful.len() as f64/own.len().max(1) as f64,"rank":null,
            "completion_ticks":average(&successful,"tick"),"completion_samples":successful.len(),"elapsed_seconds":average(&final_rows,"elapsed_seconds"),
            "tool_calls":average(&final_rows,"tool_calls"),"tool_failures":final_rows.iter().filter_map(|t| t["tool_failures"].as_u64()).sum::<u64>(),
            "usage_samples":usage_rows,"input_tokens":usage_sum("input_tokens"),"output_tokens":usage_sum("output_tokens"),"cost_usd":usage_sum("cost_usd")})
    }).collect::<Vec<_>>();
    let metrics_complete = entries
        .iter()
        .filter(|e| e["execution_issue"].is_null())
        .all(|e| e["score"]["total"].is_number());
    let compatible = entries.iter().any(|e| e["execution_issue"].is_null());
    let eligible = complete && runtime_valid && metrics_complete && compatible;
    entries.sort_by(|a, b| {
        a["execution_issue"]
            .is_string()
            .cmp(&b["execution_issue"].is_string())
            .then(
                b["score"]["total"]
                    .as_f64()
                    .partial_cmp(&a["score"]["total"].as_f64())
                    .unwrap_or(std::cmp::Ordering::Equal),
            )
            .then(
                a["candidate"]["id"]
                    .as_str()
                    .cmp(&b["candidate"]["id"].as_str()),
            )
    });
    let mut last = None;
    let mut rank = 0;
    for (i, e) in entries.iter_mut().enumerate() {
        if !e["execution_issue"].is_null() {
            continue;
        }
        if last != e["score"]["total"].as_f64() {
            rank = i + 1;
            last = e["score"]["total"].as_f64();
        }
        if eligible {
            e["rank"] = json!(rank);
        }
    }
    Ok(
        json!({"scoring_policy":scoring_policy(&batch["suite"]),"batch":batch,"status":if eligible{"completed"}else if complete && !runtime_valid{"runtime_mismatch"}else if complete && !metrics_complete{"metrics_missing"}else if complete && !compatible{"incompatible"}else{"running"},"ranked":eligible,
        "expected":rows.len(),"finished":rows.iter().filter(finalized).count(),"entries":entries,"trials":rows,
        "identity_source":"client_reported","usage_source":"client_reported","scoring":"按综合得分从高到低排名：验收 60 分、完成度 10 分、耗时 15 分、步数 10 分、工具效率 5 分；同总分并列。历史运行以同一公式重算，原始记录与批次快照保持不变。"}),
    )
}

pub(super) fn public_read_allowed(method: &axum::http::Method, path: &str) -> bool {
    if method != axum::http::Method::GET {
        return false;
    }
    match path.strip_prefix("/leaderboard/v1/public/") {
        Some("suites" | "batches") => true,
        Some(tail) => tail
            .strip_prefix("batches/")
            .is_some_and(|id| Uuid::parse_str(id).is_ok()),
        None => false,
    }
}

fn public_fields(value: &Value, keys: &[&str]) -> Value {
    let mut out = serde_json::Map::new();
    for key in keys {
        if let Some(v) = value.get(*key) {
            out.insert((*key).to_string(), v.clone());
        }
    }
    Value::Object(out)
}

fn public_batch(value: &Value) -> Value {
    public_fields(
        value,
        &[
            "id",
            "name",
            "suite",
            "candidate_ids",
            "repetitions",
            "created_at",
            "runtime_digest",
            "compatibility_only",
        ],
    )
}

fn public_reason(value: &Value) -> Value {
    match value.as_str() {
        None => Value::Null,
        Some(
            "objective_satisfied"
            | "world_failed"
            | "spare_part_exhausted"
            | "maintenance_evidence_incomplete"
            | "transport_interruption_missing"
            | "tick_budget_exhausted"
            | "wall_budget_exhausted"
            | "budget_exhausted"
            | "cancelled"
            | "failed"
            | "timeout"
            | "operator_cancelled"
            | "agent_cancelled"
            | "integration_revoked"
            | "world_session_lost"
            | "session_limit"
            | "evaluation_runtime_mismatch"
            | "evaluation_runtime_unavailable",
        ) => value.clone(),
        _ => json!("execution_failed"),
    }
}

fn public_board(value: &Value) -> Value {
    let mut out = public_fields(
        value,
        &[
            "status",
            "ranked",
            "expected",
            "finished",
            "identity_source",
            "usage_source",
            "scoring",
            "scoring_policy",
        ],
    );
    out["batch"] = public_batch(&value["batch"]);
    out["entries"] = json!(value["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|entry| {
            let mut row = public_fields(
                entry,
                &[
                    "rank",
                    "score",
                    "execution_issue",
                    "expected",
                    "finished",
                    "successful",
                    "success_rate",
                    "completion_ticks",
                    "completion_samples",
                    "elapsed_seconds",
                    "tool_calls",
                    "tool_failures",
                    "usage_samples",
                    "input_tokens",
                    "output_tokens",
                    "cost_usd",
                ],
            );
            row["candidate"] = public_fields(
                &entry["candidate"],
                &[
                    "id",
                    "agent_name",
                    "agent_version",
                    "provider",
                    "model",
                    "model_version",
                    "config_sha256",
                    "agent_config_sha256",
                    "identity_source",
                    "created_at",
                ],
            );
            row
        })
        .collect::<Vec<_>>());
    out["trials"] = json!(value["trials"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|trial| {
            let mut row = public_fields(
                trial,
                &[
                    "id",
                    "candidate_id",
                    "seed",
                    "repeat",
                    "attempt",
                    "status",
                    "score",
                    "run_id",
                    "success",
                    "tick",
                    "elapsed_seconds",
                    "task_completed",
                    "task_total",
                    "tool_calls",
                    "tool_failures",
                    "archive_status",
                    "runtime_digest",
                ],
            );
            row["reason"] = public_reason(&trial["reason"]);
            if trial["archive_start"].is_object() {
                row["archive_start"] = public_fields(
                    &trial["archive_start"],
                    &["tick", "revision", "last_event_seq"],
                );
            }
            if trial["experiment_score"].is_object() {
                let score = &trial["experiment_score"];
                let mut public = public_fields(
                    score,
                    &[
                        "completed",
                        "total_ticks",
                        "interrupted",
                        "reassignment_delay",
                    ],
                );
                for key in ["fault", "reassignment"] {
                    if score[key].is_object() {
                        public[key] = public_fields(&score[key], &["seq", "tick", "agent_id"]);
                    }
                }
                row["experiment_score"] = public;
            }
            if trial["execution_report"].is_object() {
                row["execution_report"] = public_fields(
                    &trial["execution_report"],
                    &["outcome", "evidence_sha256", "source"],
                );
            }
            row["previous_attempts"] = json!(trial["previous_attempts"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|attempt| {
                    let mut old = public_fields(attempt, &["run_id", "attempt"]);
                    old["reason"] = public_reason(&attempt["reason"]);
                    old
                })
                .collect::<Vec<_>>());
            row
        })
        .collect::<Vec<_>>());
    out
}

async fn public_suites(State(s): State<RunService>) -> ApiResult {
    Ok(Json(json!({"suites":catalog(&s)?})))
}
async fn public_batches(State(s): State<RunService>) -> ApiResult {
    let batches = s.store.transaction(|tx| {
        let mut batches = all(tx,"evaluation_batches")?;
        batches.retain(|b|!evaluations::private_suite(&b["suite"]));
        for batch in &mut batches {
            let (total, incompatible):(u64,u64)=tx.query_row("SELECT COUNT(*), COALESCE(SUM(json_extract(r.body,'$.outcome')='unsupported_protocol'),0) FROM evaluation_trials t LEFT JOIN evaluation_execution_reports r ON r.trial=t.id AND r.attempt=json_extract(t.body,'$.attempt') WHERE t.batch=?",[field(batch,"id")?],|row|Ok((row.get(0)?,row.get(1)?)))?;
            batch["compatibility_only"]=json!(total>0 && total==incompatible);
        }
        Ok(batches)
    })?;
    Ok(Json(
        json!({"batches":batches.iter().map(public_batch).collect::<Vec<_>>()}),
    ))
}
async fn public_get_board(State(s): State<RunService>, Path(id): Path<String>) -> ApiResult {
    let b = s
        .store
        .transaction(|tx| read(tx, "evaluation_batches", &id))?;
    if evaluations::private_suite(&b["suite"]) {
        return Err(anyhow!("evaluation_not_found").into());
    }
    Ok(Json(public_board(&board(&s, &id)?)))
}

pub(super) fn router() -> Router<RunService> {
    Router::new()
        .route("/leaderboard/v1/public/suites", get(public_suites))
        .route("/leaderboard/v1/public/batches", get(public_batches))
        .route("/leaderboard/v1/public/batches/{id}", get(public_get_board))
        .route(
            "/leaderboard/v1/suites",
            get(list_suites).post(publish_suite),
        )
        .route(
            "/leaderboard/v1/candidates",
            get(list_candidates).post(create_candidate),
        )
        .route(
            "/leaderboard/v1/batches",
            get(list_batches).post(create_batch),
        )
        .route("/leaderboard/v1/batches/{id}", get(get_board))
        .route("/leaderboard/v1/trials/{id}/retry", post(retry))
        .route(
            "/leaderboard/v1/trials/{id}/execution-report",
            post(report_execution),
        )
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExecutionReportInput {
    run_id: String,
    outcome: String,
    evidence_sha256: String,
}
async fn report_execution(
    State(s): State<RunService>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<ExecutionReportInput>,
) -> ApiResult {
    operator(&s, &h)?;
    Ok(Json(register_execution_report(&s, &id, input)?))
}
fn register_execution_report(
    s: &RunService,
    id: &str,
    input: ExecutionReportInput,
) -> Result<Value> {
    ensure!(
        matches!(
            input.outcome.as_str(),
            "unsupported_protocol" | "agent_execution_error"
        ) && input.evidence_sha256.len() == 64
            && input.evidence_sha256.bytes().all(|c| c.is_ascii_hexdigit()),
        "invalid_execution_report"
    );
    let body = json!({"run_id":input.run_id,"outcome":input.outcome,"evidence_sha256":input.evidence_sha256,"source":"operator_reported"});
    s.store.transaction(|tx| {
        let trial = read(tx, "evaluation_trials", id)?;
        let run = current_run(tx, &trial)?;
        ensure!(
            terminal(&run) && run["run_id"] == input.run_id && run["result"]["success"] != true,
            "evaluation_report_not_allowed"
        );
        tx.execute(
            "INSERT OR IGNORE INTO evaluation_execution_reports VALUES(?,?,?)",
            params![id, trial["attempt"].as_u64().unwrap_or(0), body.to_string()],
        )?;
        let stored: String = tx.query_row(
            "SELECT body FROM evaluation_execution_reports WHERE trial=? AND attempt=?",
            params![id, trial["attempt"].as_u64().unwrap_or(0)],
            |r| r.get(0),
        )?;
        ensure!(
            serde_json::from_str::<Value>(&stored)? == body,
            "execution_report_conflict"
        );
        Ok(())
    })?;
    Ok(body)
}
fn operator(s: &RunService, h: &HeaderMap) -> Result<Principal> {
    let p = principal(s, h)?;
    ensure!(p.operator, "forbidden");
    Ok(p)
}
async fn list_suites(State(s): State<RunService>, h: HeaderMap) -> ApiResult {
    operator(&s, &h)?;
    Ok(Json(json!({"suites":catalog(&s)?})))
}
async fn list_candidates(State(s): State<RunService>, h: HeaderMap) -> ApiResult {
    operator(&s, &h)?;
    Ok(Json(
        json!({"candidates":s.store.transaction(|tx| all(tx,"evaluation_candidates"))?}),
    ))
}
async fn create_candidate(
    State(s): State<RunService>,
    h: HeaderMap,
    Json(raw): Json<Value>,
) -> ApiResult {
    operator(&s, &h)?;
    Ok(Json(register_candidate(&s, raw)?))
}
fn register_candidate(s: &RunService, raw: Value) -> Result<Value> {
    let v: CandidateInput = serde_json::from_value(raw).context("invalid_evaluation_candidate")?;
    for text in [
        &v.integration_id,
        &v.agent_name,
        &v.agent_version,
        &v.provider,
        &v.model,
        &v.model_version,
    ] {
        text_field(text)?;
    }
    ensure!(
        v.settings.is_object() && v.settings.to_string().len() <= 4096,
        "invalid_evaluation_settings"
    );
    ensure!(
        s.store
            .integrations()?
            .iter()
            .any(|(_, b)| b["id"] == v.integration_id
                && b["transport_demo"] != true
                && b["revoked"] != true
                && b["expires_at"].as_u64().unwrap_or(0) > now()),
        "integration_not_found"
    );
    let mut body = serde_json::to_value(v)?;
    let digest = hash(&body.to_string());
    let id = format!("candidate-{}", &digest[..24]);
    body["id"] = json!(id);
    body["config_sha256"] = json!(digest);
    body["identity_source"] = json!("client_reported");
    body["created_at"] = json!(now());
    body["agent_config_sha256"] = json!(hash(&json!({"agent_name":body["agent_name"],"agent_version":body["agent_version"],"settings":body["settings"]}).to_string()));
    let saved = s.store.transaction(|tx| {
        tx.execute(
            "INSERT OR IGNORE INTO evaluation_candidates VALUES(?,?)",
            params![id, body.to_string()],
        )?;
        read(tx, "evaluation_candidates", &id)
    })?;
    Ok(saved)
}
async fn create_batch(
    State(s): State<RunService>,
    h: HeaderMap,
    Json(raw): Json<Value>,
) -> ApiResult {
    operator(&s, &h)?;
    Ok(Json(register_batch(&s, raw)?))
}
fn register_batch(s: &RunService, raw: Value) -> Result<Value> {
    let mut v: BatchInput = serde_json::from_value(raw).context("invalid_evaluation_batch")?;
    text_field(&v.name)?;
    text_field(&v.request_id)?;
    ensure!(
        (1..=5).contains(&v.repetitions) && (1..=16).contains(&v.candidate_ids.len()),
        "invalid_evaluation_size"
    );
    v.candidate_ids.sort();
    v.candidate_ids.dedup();
    ensure!(
        v.suite_id.is_empty() == v.evaluation_release_id.is_some(),
        "invalid_evaluation_batch"
    );
    let release = v
        .evaluation_release_id
        .as_ref()
        .map(|id| evaluations::load_release(s, id))
        .transpose()?;
    if release.is_some() {
        ensure!(evaluations::access(s)?.claim, "evaluation_claims_disabled");
    }
    let suite = match &release {
        Some(r) => evaluations::manifest(r),
        None => catalog(s)?
            .into_iter()
            .find(|s| s["id"] == v.suite_id)
            .context("suite_not_found")?,
    };
    let signature = hash(&serde_json::to_value(&v)?.to_string());
    let saved = s.store.transaction(|tx| {
        let existing: Option<(String,String)> = tx.query_row("SELECT signature,body FROM evaluation_batches WHERE request=?",[&v.request_id],|r| Ok((r.get(0)?,r.get(1)?))).optional()?;
        if let Some((sig,body)) = existing { ensure!(sig==signature,"request_id_conflict"); return Ok(serde_json::from_str::<Value>(&body)?); }
        ensure!(release.is_some() || available(&suite), "suite_version_unavailable");
        if let Some(id)=&v.evaluation_release_id{
            ensure!(!Store::evaluation_blocked(tx,id)?,"evaluation_release_blocked");
        }
        let candidates = v.candidate_ids.iter().map(|id|read(tx,"evaluation_candidates",id)).collect::<Result<Vec<_>>>()?;
        for c in &candidates {
            let owner: Option<String> = tx.query_row("SELECT body FROM integrations WHERE id=?",[field(c,"integration_id")?],|r|r.get(0)).optional()?;
            let owner: Value = serde_json::from_str(&owner.context("integration_not_found")?)?;
            ensure!(owner["revoked"] != true && owner["expires_at"].as_u64().unwrap_or(0)>now(),"integration_not_found");
            if release.is_some() {
                ensure!(owner["transport_demo"]!=true && owner["coordinator"]==true && c["settings"]["evaluation_protocol"]==evaluations::PROTOCOL,"evaluation_protocol_required");
            } else {
                ensure!(owner["scenes"].as_array().is_some_and(|scenes|scenes.contains(&suite["scene_id"])),"evaluation_scope_mismatch");
            }
            ensure!(owner["max_wall_seconds"].as_u64()>=suite["config"]["max_wall_seconds"].as_u64(),"evaluation_scope_mismatch");
        }
        let id=Uuid::new_v4().to_string();
        let body=json!({"id":id,"name":v.name,"candidate_ids":v.candidate_ids,"suite":suite,"repetitions":v.repetitions,"created_at":now(),"runtime_digest":suite["runtime_digest"]});
        tx.execute("INSERT INTO evaluation_batches VALUES(?,?,?,?)",params![id,v.request_id,signature,body.to_string()])?;
        if let Some(exam)=&release {
            for t in evaluations::shuffle_trials(exam,&id,&candidates,v.repetitions) {
                tx.execute("INSERT INTO evaluation_trials VALUES(?,?,?,?)",params![field(&t,"id")?,id,field(&t,"candidate_id")?,t.to_string()])?;
            }
            return Ok(body);
        }
        // Rotate participant order per case to avoid always giving one participant the first slot.
        for (seed_index,seed) in suite["seeds"].as_array().unwrap().iter().enumerate() {
            for repeat in 0..v.repetitions {
                for offset in 0..candidates.len() {
                    let c=&candidates[(offset+seed_index+repeat as usize)%candidates.len()];
                    let trial_id=Uuid::new_v4().to_string();
                    let t=json!({"id":trial_id,"batch_id":id,"candidate_id":c["id"],"seed":seed,"repeat":repeat+1,"attempt":0,"previous_attempts":[]});
                    tx.execute("INSERT INTO evaluation_trials VALUES(?,?,?,?)",params![trial_id,id,field(c,"id")?,t.to_string()])?;
                }
            }
        }
        Ok(body)
    })?;
    Ok(saved)
}
async fn list_batches(State(s): State<RunService>, h: HeaderMap) -> ApiResult {
    operator(&s, &h)?;
    Ok(Json(
        json!({"batches":s.store.transaction(|tx| all(tx,"evaluation_batches"))?}),
    ))
}
async fn get_board(State(s): State<RunService>, h: HeaderMap, Path(id): Path<String>) -> ApiResult {
    operator(&s, &h)?;
    Ok(Json(board(&s, &id)?))
}
async fn retry(
    State(s): State<RunService>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<Value>,
) -> ApiResult {
    operator(&s, &h)?;
    let expected = input["expected_attempt"]
        .as_u64()
        .context("invalid_evaluation_attempt")?;
    if expected >= 5 {
        return Err(anyhow!("evaluation_retry_limit").into());
    }
    s.store.transaction(|tx| {
        let mut latest = read(tx, "evaluation_trials", &id)?;
        if latest["attempt"].as_u64() == Some(expected + 1) {
            return Ok(());
        }
        ensure!(latest["attempt"] == expected, "evaluation_attempt_conflict");
        let run = current_run(tx, &latest)?;
        ensure!(
            terminal(&run) && infrastructure_reason(&run) && evaluations::compatible(&run),
            "evaluation_retry_not_allowed"
        );
        ensure!(expected < 5, "evaluation_retry_limit");
        latest["previous_attempts"]
            .as_array_mut()
            .unwrap()
            .push(json!({"run_id":run["run_id"],"reason":run["reason"],"attempt":expected}));
        latest["attempt"] = json!(expected + 1);
        tx.execute(
            "UPDATE evaluation_trials SET body=? WHERE id=?",
            params![latest.to_string(), id],
        )?;
        tx.execute("DELETE FROM evaluation_usage WHERE trial=?", [&id])?;
        Ok(())
    })?;
    Ok(Json(json!({"trial_id":id,"status":"pending"})))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        s: RunService,
        path: PathBuf,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }
    fn fixture() -> Fixture {
        let path = std::env::temp_dir().join(format!("3dbox-evaluation-{}", Uuid::new_v4()));
        let s = RunService {
            store: Store::open(&path).unwrap(),
            client: Client::new(),
            world: Arc::from("http://127.0.0.1:1"),
            operator_hash: Some(hash("test-operator")),
            console_url: "http://localhost".into(),
            locks: Default::default(),
            create_lock: Default::default(),
            data_dir: path.clone(),
            rate_windows: Default::default(),
            streams: Arc::new(tokio::sync::Semaphore::new(4)),
        };
        s.store.put_integration("integration","test-hash",&json!({"id":"integration","label":"test","revoked":false,"expires_at":now()+3600,"scenes":[PARK_SCENE,CONTENTION_SCENE],"max_wall_seconds":1800})).unwrap();
        Fixture { s, path }
    }
    fn registered(s: &RunService, name: &str) -> Value {
        register_candidate(s,json!({"integration_id":"integration","agent_name":name,"agent_version":"v1","provider":"test","model":"m","model_version":"snapshot-1","settings":{"temperature":0}})).unwrap()
    }
    fn batch(s: &RunService, candidates: &[Value], repetitions: u64) -> Value {
        register_batch(s,json!({"request_id":"batch-request","name":"test batch","suite_id":"transport-interruption-v1","candidate_ids":candidates.iter().map(|c|c["id"].clone()).collect::<Vec<_>>(),"repetitions":repetitions})).unwrap()
    }
    fn runtime() -> Value {
        json!({"instanceId":"test-instance","sourceSha256":{"world-core.js":"a"},"taskBackend":"js"})
    }
    fn finish(s: &RunService, t: &Value, status: &str, reason: &str) -> Value {
        let r = json!({"run_id":Uuid::new_v4().to_string(),"request_id":format!("trial-{}-{}",t["id"],t["attempt"]),"owner_id":"integration","status":status,"reason":reason,
            "created_at":100,"finished_at":110,"tick":100,"conditions":[{"done":true},{"done":status=="completed"}],"result":{"success":status=="completed"},"archive_status":"ready",
            "recording_context":{"runtime":runtime()},"evaluation":{"trial_id":t["id"],"attempt":t["attempt"]}});
        s.store
            .create(
                r.clone(),
                "integration",
                r["run_id"].as_str().unwrap(),
                "signature",
                4,
            )
            .unwrap();
        s.store
            .transaction(|tx| {
                let mut b = read(tx, "evaluation_batches", t["batch_id"].as_str().unwrap())?;
                b["runtime_digest"] = json!(runtime_digest(&r));
                tx.execute(
                    "UPDATE evaluation_batches SET body=? WHERE id=?",
                    params![b.to_string(), field(t, "batch_id")?],
                )?;
                Ok(())
            })
            .unwrap();
        r
    }
    #[test]
    fn indexed_trial_and_run_queries_preserve_scope_attempt_and_order() {
        let f = fixture();
        let s = &f.s;
        let me = Principal {
            id: "integration".into(),
            operator: false,
            scopes: json!({}),
        };
        let other = Principal {
            id: "other".into(),
            ..me.clone()
        };
        s.store
            .put_integration(
                "other",
                "other-hash",
                &json!({
                    "id":"other", "expires_at":now()+3600, "scenes":[PARK_SCENE],
                    "max_wall_seconds":1800
                }),
            )
            .unwrap();
        let a = registered(s, "a");
        let b = registered(s, "b");
        let c = register_candidate(
            s,
            json!({
                "integration_id":"other", "agent_name":"c", "agent_version":"v1",
                "provider":"test", "model":"m", "model_version":"v1"
            }),
        )
        .unwrap();
        let first = batch(s, &[a.clone(), b, c.clone()], 1);
        let second = register_batch(
            s,
            json!({
                "request_id":"batch-two", "name":"next", "suite_id":"transport-interruption-v1",
                "candidate_ids":[a["id"]]
            }),
        )
        .unwrap();
        let all = work(s, &me, &json!({})).unwrap();
        assert_eq!(all["candidates"].as_array().unwrap().len(), 2);
        let own = work(s, &me, &json!({"candidate_id":a["id"]})).unwrap();
        assert_eq!(own["candidates"], json!([a]));
        let trials = own["trials"].as_array().unwrap();
        assert_eq!(trials.len(), 2);
        assert_eq!(trials[0]["batch_id"], second["id"]);
        assert_eq!(trials[1]["batch_id"], first["id"]);
        assert_eq!(
            work(s, &other, &json!({})).unwrap()["trials"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            work(s, &me, &json!({"candidate_id":c["id"]})).unwrap()["trials"],
            json!([])
        );

        let current = finish(s, &trials[0], "completed", "done");
        let mut different_attempt = trials[0].clone();
        different_attempt["attempt"] = json!(1);
        let later = finish(s, &different_attempt, "failed", "timeout");
        s.store
            .create(
                json!({
                    "run_id":"different-user","owner_id":"other","status":"running",
                    "session":{"observer_token":"private"},"credentials":{"token":"private"}
                }),
                "other",
                "request",
                "other",
                1,
            )
            .unwrap();
        let board = board(s, field(&second, "id").unwrap()).unwrap();
        assert_eq!(board["trials"].as_array().unwrap().len(), 1);
        assert_eq!(board["trials"][0]["run_id"], current["run_id"]);
        let own = s.list(&me).unwrap();
        assert_eq!(own["runs"].as_array().unwrap().len(), 2);
        assert_eq!(own["runs"][0]["run_id"], later["run_id"]);
        assert_eq!(own["runs"][1]["run_id"], current["run_id"]);
        let theirs = s.list(&other).unwrap();
        assert_eq!(theirs["runs"].as_array().unwrap().len(), 1);
        assert_eq!(theirs["runs"][0]["can_observe"], true);
        assert!(!theirs.to_string().contains("private"));
        let active = s.store.active_runs().unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0]["run_id"], "different-user");
        let operator = s.authenticate("test-operator").unwrap();
        assert_eq!(
            s.list(&operator).unwrap()["runs"].as_array().unwrap().len(),
            3
        );
    }
    #[test]
    fn anonymous_access_is_limited_to_public_get_routes() {
        use axum::http::Method;
        for path in [
            "/leaderboard/v1/public/suites",
            "/leaderboard/v1/public/batches",
            "/leaderboard/v1/public/batches/123e4567-e89b-12d3-a456-426614174000",
        ] {
            assert!(public_read_allowed(&Method::GET, path));
            for method in [Method::POST, Method::PUT, Method::DELETE, Method::HEAD] {
                assert!(!public_read_allowed(&method, path));
            }
        }
        for path in [
            "/leaderboard/v1/batches",
            "/runs/v1/runs",
            "/leaderboard/v1/public/candidates",
            "/leaderboard/v1/public/batches/not-a-uuid",
            "/leaderboard/v1/public/batches/123e4567-e89b-12d3-a456-426614174000/retry",
        ] {
            assert!(!public_read_allowed(&Method::GET, path));
        }
    }
    #[test]
    fn public_results_preserve_scores_without_exposing_private_configuration() {
        let f = fixture();
        let c = register_candidate(&f.s,json!({"integration_id":"integration","agent_name":"public agent","agent_version":"v1","provider":"test","model":"m","model_version":"v1","settings":{"api_key":"DO_NOT_PUBLISH"}})).unwrap();
        let b = batch(&f.s, &[c], 1);
        let t =
            f.s.store
                .transaction(|tx| all(tx, "evaluation_trials"))
                .unwrap()
                .pop()
                .unwrap();
        finish(&f.s, &t, "completed", "DO_NOT_PUBLISH");
        let mut private = board(&f.s, field(&b, "id").unwrap()).unwrap();
        private["internal"] = json!("DO_NOT_PUBLISH");
        private["batch"]["owner_token"] = json!("DO_NOT_PUBLISH");
        private["entries"][0]["internal"] = json!("DO_NOT_PUBLISH");
        private["trials"][0]["previous_attempts"] = json!([{"run_id":"old-run","attempt":0,"reason":"DO_NOT_PUBLISH","token":"DO_NOT_PUBLISH"}]);
        let public = public_board(&private);
        let serialized = public.to_string();
        assert!(!serialized.contains("DO_NOT_PUBLISH"));
        assert!(!serialized.contains("integration_id"));
        assert!(!serialized.contains("settings"));
        assert_eq!(public["ranked"], private["ranked"]);
        for key in [
            "rank",
            "successful",
            "success_rate",
            "completion_ticks",
            "tool_calls",
        ] {
            assert_eq!(public["entries"][0][key], private["entries"][0][key]);
        }
        assert_eq!(public["trials"][0]["reason"], "execution_failed");
        assert_eq!(
            public["trials"][0]["previous_attempts"][0]["run_id"],
            "old-run"
        );
    }
    #[test]
    fn candidates_are_immutable_and_batches_are_idempotent() {
        let f = fixture();
        let a = registered(&f.s, "agent");
        let b = registered(&f.s, "agent");
        assert_eq!(a, b);
        let changed=register_candidate(&f.s,json!({"integration_id":"integration","agent_name":"agent","agent_version":"v1","provider":"test","model":"m","model_version":"snapshot-1","settings":{"temperature":1}})).unwrap();
        assert_ne!(a["id"], changed["id"]);
        let first = batch(&f.s, &[a.clone(), changed.clone()], 3);
        assert_eq!(first, batch(&f.s, &[changed, a], 3));
        assert_eq!(
            f.s.store
                .transaction(|tx| all(tx, "evaluation_trials"))
                .unwrap()
                .len(),
            6
        );
        assert!(register_batch(&f.s,json!({"request_id":"batch-request","name":"changed","suite_id":"transport-interruption-v1","candidate_ids":[b["id"]]})).is_err());
        assert!(register_candidate(&f.s,json!({"integration_id":"missing","agent_name":"a","agent_version":"v1","provider":"p","model":"m","model_version":"v1"})).is_err());
    }
    #[test]
    fn ranking_counts_failures_and_cancellations_and_waits_for_the_whole_batch() {
        let f = fixture();
        let a = registered(&f.s, "agent-a");
        let b = registered(&f.s, "agent-b");
        let batch = batch(&f.s, &[a.clone(), b], 3);
        let trials =
            f.s.store
                .transaction(|tx| all(tx, "evaluation_trials"))
                .unwrap();
        assert_eq!(
            board(&f.s, field(&batch, "id").unwrap()).unwrap()["ranked"],
            false
        );
        for (i, t) in trials.iter().enumerate() {
            let completed = if t["candidate_id"] == a["id"] {
                t["repeat"] != 3
            } else {
                t["repeat"] == 1
            };
            finish(
                &f.s,
                t,
                if completed {
                    "completed"
                } else if i % 2 == 0 {
                    "cancelled"
                } else {
                    "timeout"
                },
                "test",
            );
            if i + 1 < trials.len() {
                assert_eq!(
                    board(&f.s, field(&batch, "id").unwrap()).unwrap()["entries"][0]["rank"],
                    Value::Null
                );
            }
        }
        let result = board(&f.s, field(&batch, "id").unwrap()).unwrap();
        assert_eq!(result["ranked"], true);
        assert_eq!(result["entries"][0]["candidate"]["id"], a["id"]);
        assert_eq!(result["entries"][0]["successful"], 2);
        assert_eq!(result["entries"][0]["expected"], 3);
        assert_eq!(result["entries"][1]["rank"], 2);
        assert_eq!(result["entries"][0]["completion_samples"], 2);
        assert_eq!(result["entries"][0]["cost_usd"], Value::Null);
    }
    #[test]
    fn composite_scores_reward_success_and_measured_efficiency() {
        let suite = json!({"config":{"max_wall_seconds":100,"max_ticks":1000}});
        let successful = json!({"status":"completed","success":true,"task_completed":2,"task_total":2,"elapsed_seconds":20,"tick":200,"tool_calls":50});
        let baseline = trial_score(&successful, &suite);
        assert_eq!(
            baseline,
            json!({"total":92.5,"acceptance":60.0,"completion":10.0,"elapsed":12.0,"ticks":8.0,"tools":2.5})
        );
        for (metric, value, expected) in [
            ("elapsed_seconds", 80, 83.5),
            ("tick", 500, 89.5),
            ("tool_calls", 150, 91.25),
        ] {
            let mut slower = successful.clone();
            slower[metric] = json!(value);
            assert_eq!(trial_score(&slower, &suite)["total"], expected);
        }
        let failed = json!({"status":"cancelled","success":false,"task_completed":1,"task_total":2,"elapsed_seconds":0,"tick":0,"tool_calls":0});
        assert_eq!(
            trial_score(&failed, &suite),
            json!({"total":5.0,"acceptance":0.0,"completion":5.0,"elapsed":0.0,"ticks":0.0,"tools":0.0})
        );
        let mut over_budget = successful.clone();
        over_budget["elapsed_seconds"] = json!(200);
        over_budget["tick"] = json!(2000);
        assert_eq!(trial_score(&over_budget, &suite)["total"], 72.5);
        let mut missing = successful.clone();
        missing["tool_calls"] = Value::Null;
        assert_eq!(trial_score(&missing, &suite)["total"], Value::Null);
        let mut pending = successful.clone();
        pending["status"] = json!("running");
        assert_eq!(trial_score(&pending, &suite)["total"], Value::Null);
        let a = json!({"score":baseline});
        let b = json!({"score":trial_score(&failed,&suite)});
        assert_eq!(combined_score(&[&a, &b])["total"], 48.75);
        let unfinished = json!({"score":trial_score(&pending,&suite)});
        assert_eq!(combined_score(&[&a, &unfinished])["total"], Value::Null);
    }
    #[test]
    fn ties_share_a_rank_and_runtime_changes_block_ranking() {
        let f = fixture();
        let a = registered(&f.s, "agent-a");
        let b = registered(&f.s, "agent-b");
        let batch = batch(&f.s, &[a, b], 1);
        let trials =
            f.s.store
                .transaction(|tx| all(tx, "evaluation_trials"))
                .unwrap();
        for t in &trials {
            finish(&f.s, t, "completed", "objective_satisfied");
        }
        let result = board(&f.s, field(&batch, "id").unwrap()).unwrap();
        assert_eq!(result["entries"][0]["rank"], 1);
        assert_eq!(result["entries"][1]["rank"], 1);
        let id = result["trials"][0]["run_id"].as_str().unwrap();
        f.s.store
            .edit(
                id,
                |r| {
                    r["finished_at"] = json!(1000);
                    Ok(())
                },
                "",
                Value::Null,
            )
            .unwrap();
        let differentiated = board(&f.s, field(&batch, "id").unwrap()).unwrap();
        assert_eq!(differentiated["entries"][0]["rank"], 1);
        assert_eq!(differentiated["entries"][1]["rank"], 2);
        assert_eq!(
            differentiated["entries"][0]["success_rate"],
            differentiated["entries"][1]["success_rate"]
        );
        assert!(
            differentiated["entries"][0]["score"]["total"]
                .as_f64()
                .unwrap()
                > differentiated["entries"][1]["score"]["total"]
                    .as_f64()
                    .unwrap()
        );
        f.s.store
            .edit(
                id,
                |r| {
                    r["event_cursor"] = json!(MAX_RUN_EVENTS);
                    Ok(())
                },
                "",
                Value::Null,
            )
            .unwrap();
        let missing = board(&f.s, field(&batch, "id").unwrap()).unwrap();
        assert_eq!(missing["status"], "metrics_missing");
        assert_eq!(missing["ranked"], false);
        assert!(missing["entries"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["rank"].is_null()));
        f.s.store
            .edit(
                id,
                |r| {
                    r["event_cursor"] = json!(0);
                    Ok(())
                },
                "",
                Value::Null,
            )
            .unwrap();
        f.s.store
            .edit(
                id,
                |r| {
                    r["recording_context"]["runtime"]["taskBackend"] = json!("rust");
                    Ok(())
                },
                "",
                Value::Null,
            )
            .unwrap();
        assert_eq!(
            board(&f.s, field(&batch, "id").unwrap()).unwrap()["ranked"],
            false
        );
    }
    #[tokio::test]
    async fn incompatible_models_retain_evidence_without_execution_ranks() {
        let f = fixture();
        let c = registered(&f.s, "unsupported");
        let b = batch(&f.s, &[c], 1);
        let t =
            f.s.store
                .transaction(|tx| all(tx, "evaluation_trials"))
                .unwrap()
                .pop()
                .unwrap();
        let run = finish(&f.s, &t, "cancelled", "agent_cancelled");
        f.s.store
            .edit(
                field(&run, "run_id").unwrap(),
                |r| {
                    r["conditions"] = Value::Null;
                    Ok(())
                },
                "",
                Value::Null,
            )
            .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            "Bearer test-operator".parse().unwrap(),
        );
        let _ = report_execution(
            State(f.s.clone()),
            headers,
            Path(field(&t, "id").unwrap().into()),
            Json(ExecutionReportInput {
                run_id: field(&run, "run_id").unwrap().into(),
                outcome: "unsupported_protocol".into(),
                evidence_sha256: "a".repeat(64),
            }),
        )
        .await
        .unwrap();
        let result = board(&f.s, field(&b, "id").unwrap()).unwrap();
        assert_eq!(result["status"], "incompatible");
        assert_eq!(result["ranked"], false);
        assert!(result["entries"][0]["score"]["total"].is_null());
        assert!(result["entries"][0]["rank"].is_null());
        assert_eq!(
            result["entries"][0]["execution_issue"],
            "unsupported_protocol"
        );
        assert_eq!(result["trials"][0]["status"], "cancelled");
        let batches = public_batches(State(f.s.clone())).await.unwrap().0;
        assert_eq!(batches["batches"][0]["compatibility_only"], true);
        assert_eq!(
            public_board(&result)["trials"][0]["execution_report"]["evidence_sha256"],
            "a".repeat(64)
        );
    }
    #[test]
    fn trial_pages_are_scoped_and_stable_across_newer_inserts() {
        let f = fixture();
        let a = registered(&f.s, "agent-a");
        let b = registered(&f.s, "agent-b");
        let first = batch(&f.s, &[a.clone(), b.clone()], 5);
        let p = Principal {
            id: "integration".into(),
            operator: false,
            scopes: json!({}),
        };
        let page = work(&f.s, &p, &json!({"candidate_id":a["id"],"limit":2})).unwrap();
        assert_eq!(page["candidates"].as_array().unwrap().len(), 1);
        assert_eq!(page["trials"].as_array().unwrap().len(), 2);
        let second = register_batch(
            &f.s,
            json!({
                "request_id":"second","name":"second","candidate_ids":[a["id"]],
                "suite_id":"transport-interruption-v1"
            }),
        )
        .unwrap();
        let tail = work(
            &f.s,
            &p,
            &json!({"candidate_id":a["id"],"cursor":page["next_cursor"]}),
        )
        .unwrap();
        assert!(tail["next_cursor"].is_null());
        let combined: Vec<_> = [&page, &tail]
            .iter()
            .flat_map(|r| r["trials"].as_array().unwrap())
            .collect();
        assert_eq!(combined.len(), 5);
        let scoped = work(
            &f.s,
            &p,
            &json!({"candidate_id":a["id"],"batch_id":first["id"]}),
        )
        .unwrap();
        assert_eq!(json!(combined), scoped["trials"]);
        let both = work(&f.s, &p, &json!({"batch_id":first["id"]})).unwrap();
        assert_eq!(both["trials"].as_array().unwrap().len(), 10);
        let unrelated = work(
            &f.s,
            &p,
            &json!({"candidate_id":b["id"],"batch_id":second["id"]}),
        )
        .unwrap();
        assert_eq!(unrelated["trials"], json!([]));
        let other = Principal {
            id: "another".into(),
            operator: false,
            scopes: json!({}),
        };
        for query in [
            json!({}),
            json!({"candidate_id":a["id"],"batch_id":first["id"]}),
        ] {
            let denied = work(&f.s, &other, &query).unwrap();
            assert_eq!(denied["trials"], json!([]));
            assert_eq!(denied["candidates"], json!([]));
        }
    }

    #[tokio::test]
    async fn retry_requires_platform_failure_and_usage_is_scoped_and_immutable() {
        let f = fixture();
        let a = registered(&f.s, "agent-a");
        let b = batch(&f.s, &[a], 1);
        let t =
            f.s.store
                .transaction(|tx| all(tx, "evaluation_trials"))
                .unwrap()
                .pop()
                .unwrap();
        let r = finish(&f.s, &t, "failed", "world_session_lost");
        let mut h = HeaderMap::new();
        h.insert(
            header::AUTHORIZATION,
            "Bearer test-operator".parse().unwrap(),
        );
        let _ = retry(
            State(f.s.clone()),
            h.clone(),
            Path(field(&t, "id").unwrap().into()),
            Json(json!({"expected_attempt":0})),
        )
        .await
        .unwrap();
        let _ = retry(
            State(f.s.clone()),
            h.clone(),
            Path(field(&t, "id").unwrap().into()),
            Json(json!({"expected_attempt":0})),
        )
        .await
        .unwrap();
        let next =
            f.s.store
                .transaction(|tx| read(tx, "evaluation_trials", field(&t, "id")?))
                .unwrap();
        assert_eq!(next["attempt"], 1);
        assert_eq!(next["previous_attempts"][0]["run_id"], r["run_id"]);
        let current = finish(&f.s, &next, "cancelled", "operator_cancelled");
        assert!(retry(
            State(f.s.clone()),
            h,
            Path(field(&t, "id").unwrap().into()),
            Json(json!({"expected_attempt":1}))
        )
        .await
        .is_err());
        let p = Principal {
            id: "integration".into(),
            operator: false,
            scopes: json!({}),
        };
        let u = json!({"trial_id":t["id"],"input_tokens":7,"output_tokens":3});
        for (attempt, run_id) in [
            (0, &r["run_id"]),
            (1, &r["run_id"]),
            (0, &current["run_id"]),
        ] {
            let mut stale = u.clone();
            stale["attempt"] = json!(attempt);
            stale["run_id"] = run_id.clone();
            assert!(usage(&f.s, &p, stale).is_err());
        }
        let mut guarded = u.clone();
        guarded["attempt"] = json!(1);
        guarded["run_id"] = current["run_id"].clone();
        usage(&f.s, &p, guarded).unwrap();
        usage(&f.s, &p, u.clone()).unwrap();
        usage(&f.s, &p, u.clone()).unwrap();
        assert!(usage(
            &f.s,
            &p,
            json!({"trial_id":t["id"],"input_tokens":8,"output_tokens":3})
        )
        .is_err());
        let other = Principal {
            id: "someone-else".into(),
            operator: false,
            scopes: json!({}),
        };
        assert!(usage(&f.s, &other, u).is_err());
        let result = board(&f.s, field(&b, "id").unwrap()).unwrap();
        assert_eq!(result["entries"][0]["input_tokens"], 7.0);
        assert_eq!(result["entries"][0]["cost_usd"], Value::Null);
    }
}
