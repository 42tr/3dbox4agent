//! Fixed evaluation manifests over authoritative task runs. Model identity and usage are declared.
use super::*;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::Serialize;
use std::collections::BTreeSet;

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
    suite_id: String,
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
    let mut q = tx.prepare(&format!("SELECT body FROM {table} ORDER BY rowid DESC"))?;
    let rows = q.query_map([], |r| r.get::<_, String>(0))?;
    rows.map(|r| Ok(serde_json::from_str(&r?)?)).collect()
}

fn suites() -> Vec<Value> {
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
                let mut c = common;
                c["max_ticks"] = TRANSPORT_EXPERIMENT["max_ticks"].clone();
                c["experiment"] = json!({"id":"transport-interruption-v1","controller":"external"});
                c
            },
        ),
    ];
    definitions.into_iter().map(|(id, name, scene_id, objective, seeds, config)| {
        let mut suite = json!({"id":id,"name":name,"scene_id":scene_id,"objective":objective,"seeds":seeds,"config":config,
            "scene_sha256":hash(&scene(scene_id).expect("embedded scene").to_string()),
            "scoring_version":"acceptance-v1","evaluator_sha256":hash(&format!("{}{}",include_str!("task_runs.rs"),include_str!("leaderboard.rs")))});
        suite["digest"] = json!(hash(&suite.to_string())); suite
    }).collect()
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
fn runtime_digest(run: &Value) -> Option<String> {
    let mut runtime = run["recording_context"]["runtime"].clone();
    let fields = runtime.as_object_mut()?;
    if fields.get("sourceSha256")?.as_object()?.is_empty() {
        return None;
    }
    fields.remove("instanceId");
    Some(hash(&runtime.to_string()))
}
fn current_run<'a>(t: &Value, runs: &'a [Value]) -> Option<&'a Value> {
    runs.iter().find(|r| {
        r["evaluation"]["trial_id"] == t["id"] && r["evaluation"]["attempt"] == t["attempt"]
    })
}
fn infrastructure_reason(r: &Value) -> bool {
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
fn measured_trial(s: &RunService, t: &Value, runs: &[Value]) -> Result<Value> {
    let Some(r) = current_run(t, runs) else {
        let mut pending = t.clone();
        pending["status"] = json!("pending");
        return Ok(pending);
    };
    let finished = terminal(r);
    let invalid = finished && infrastructure_reason(r);
    let conditions = r["conditions"].as_array();
    let complete = conditions.map(|v| v.iter().filter(|c| c["done"] == true).count());
    let (calls, failures) = s.store.tool_counts(field(r, "run_id")?)?;
    let usage = s.store.transaction(|tx| {
        let raw: Option<String> = tx
            .query_row(
                "SELECT body FROM evaluation_usage WHERE trial=?",
                [field(t, "id")?],
                |r| r.get(0),
            )
            .optional()?;
        raw.map(|v| serde_json::from_str::<Value>(&v).map_err(Into::into))
            .transpose()
    })?;
    let mut out = t.clone();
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
        .unwrap_or_else(|| if finished { r["status"].clone() } else { Value::Null });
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
    out["runtime_digest"] = json!(runtime_digest(r));
    out["usage"] = json!(usage);
    out["experiment_score"] = r["experiment_score"].clone();
    Ok(out)
}

pub(super) fn work(s: &RunService, p: &Principal, filter: Option<&str>) -> Result<Value> {
    ensure!(!p.operator, "integration_token_required");
    let (candidates, trials) = s.store.transaction(|tx| {
        Ok((
            all(tx, "evaluation_candidates")?,
            all(tx, "evaluation_trials")?,
        ))
    })?;
    let ids: BTreeSet<&str> = candidates
        .iter()
        .filter(|c| c["integration_id"] == p.id && filter.is_none_or(|f| c["id"] == f))
        .filter_map(|c| c["id"].as_str())
        .collect();
    let runs = s.store.runs()?;
    let rows = trials
        .iter()
        .filter(|t| {
            t["candidate_id"]
                .as_str()
                .is_some_and(|id| ids.contains(id))
        })
        .map(|t| measured_trial(s, t, &runs))
        .collect::<Result<Vec<_>>>()?;
    Ok(
        json!({"trials":rows,"candidates":candidates.into_iter().filter(|c| c["integration_id"] == p.id).collect::<Vec<_>>(),"workflow":"Start a pending trial with box_start_evaluation_trial; execute the returned run with the existing box tools. Resume running trials instead of starting another attempt. Platform failures require an administrator retry."}),
    )
}

pub(super) async fn start(s: &RunService, p: &Principal, id: &str) -> Result<Value> {
    ensure!(!p.operator, "integration_token_required");
    let (t, c) = trial(s, p, id)?;
    let b = s
        .store
        .transaction(|tx| read(tx, "evaluation_batches", field(&t, "batch_id")?))?;
    let suite = &b["suite"];
    ensure!(
        suites().iter().any(|v| v["digest"] == suite["digest"]),
        "suite_version_unavailable"
    );
    let mut config = suite["config"].clone();
    config["seed"] = t["seed"].clone();
    let input = json!({"request_id":format!("eval-{}-{}",id,t["attempt"]),"scene_id":suite["scene_id"],"objective":suite["objective"],"config":config});
    let mark = json!({"trial_id":id,"batch_id":b["id"],"candidate_id":c["id"],"attempt":t["attempt"],"suite_digest":suite["digest"]});
    // The mark and run are inserted in the same transaction. A lost response or restart cannot orphan a run.
    let run = s.create_with_evaluation(p, input, Some(mark)).await?;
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
    let (t, _) = trial(s, p, field(&input, "trial_id")?)?;
    let runs = s.store.runs()?;
    ensure!(
        current_run(&t, &runs).is_some_and(terminal),
        "evaluation_not_finished"
    );
    let body = json!({"attempt":t["attempt"],"input_tokens":input["input_tokens"],"output_tokens":input["output_tokens"],"cost_usd":input.get("cost_usd"),"source":"client_reported"});
    s.store.transaction(|tx| {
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
        Ok(())
    })?;
    Ok(body)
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
fn board(s: &RunService, id: &str) -> Result<Value> {
    let (batch, candidates, trials) = s.store.transaction(|tx| {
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
        let t = all(tx, "evaluation_trials")?
            .into_iter()
            .filter(|v| v["batch_id"] == id)
            .collect::<Vec<_>>();
        Ok((b, c, t))
    })?;
    let runs = s.store.runs()?;
    let rows = trials
        .iter()
        .map(|t| measured_trial(s, t, &runs))
        .collect::<Result<Vec<_>>>()?;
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
    let eligible = complete && runtime_valid;
    let mut entries = candidates.iter().map(|c| {
        let own = rows.iter().filter(|t| t["candidate_id"] == c["id"]).collect::<Vec<_>>();
        let final_rows = own.iter().copied().filter(finalized).collect::<Vec<_>>();
        let successful = final_rows.iter().copied().filter(|t| t["success"] == true).collect::<Vec<_>>();
        let usage_rows = final_rows.iter().filter(|t| t["usage"].is_object()).count();
        let usage_sum = |key: &str| {
            if final_rows.is_empty() || usage_rows != final_rows.len() || final_rows.iter().any(|t| !t["usage"][key].is_number()) { Value::Null }
            else { json!(final_rows.iter().map(|t| t["usage"][key].as_f64().unwrap()).sum::<f64>()) }
        };
        json!({"candidate":c,"expected":own.len(),"finished":final_rows.len(),"successful":successful.len(),
            "success_rate":successful.len() as f64/own.len().max(1) as f64,"rank":null,
            "completion_ticks":average(&successful,"tick"),"completion_samples":successful.len(),"elapsed_seconds":average(&final_rows,"elapsed_seconds"),
            "tool_calls":average(&final_rows,"tool_calls"),"tool_failures":final_rows.iter().filter_map(|t| t["tool_failures"].as_u64()).sum::<u64>(),
            "usage_samples":usage_rows,"input_tokens":usage_sum("input_tokens"),"output_tokens":usage_sum("output_tokens"),"cost_usd":usage_sum("cost_usd")})
    }).collect::<Vec<_>>();
    entries.sort_by(|a, b| {
        b["successful"]
            .as_u64()
            .cmp(&a["successful"].as_u64())
            .then(
                a["candidate"]["id"]
                    .as_str()
                    .cmp(&b["candidate"]["id"].as_str()),
            )
    });
    let mut last = None;
    let mut rank = 0;
    for (i, e) in entries.iter_mut().enumerate() {
        if last != e["successful"].as_u64() {
            rank = i + 1;
            last = e["successful"].as_u64();
        }
        if eligible {
            e["rank"] = json!(rank);
        }
    }
    Ok(
        json!({"batch":batch,"status":if eligible{"completed"}else if complete{"runtime_mismatch"}else{"running"},"ranked":eligible,
        "expected":rows.len(),"finished":rows.iter().filter(finalized).count(),"entries":entries,"trials":rows,
        "identity_source":"client_reported","usage_source":"client_reported","scoring":"服务端完整验收通过率；同通过率并列。批次全部完成且运行时一致后排名。完成步数仅统计成功运行。"}),
    )
}

pub(super) fn router() -> Router<RunService> {
    Router::new()
        .route("/leaderboard/v1/suites", get(list_suites))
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
}
fn operator(s: &RunService, h: &HeaderMap) -> Result<Principal> {
    let p = principal(s, h)?;
    ensure!(p.operator, "forbidden");
    Ok(p)
}
async fn list_suites(State(s): State<RunService>, h: HeaderMap) -> ApiResult {
    operator(&s, &h)?;
    Ok(Json(json!({"suites":suites()})))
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
    let suite = suites()
        .into_iter()
        .find(|s| s["id"] == v.suite_id)
        .context("suite_not_found")?;
    let signature = hash(&serde_json::to_value(&v)?.to_string());
    let saved = s.store.transaction(|tx| {
        let existing: Option<(String,String)> = tx.query_row("SELECT signature,body FROM evaluation_batches WHERE request=?",[&v.request_id],|r| Ok((r.get(0)?,r.get(1)?))).optional()?;
        if let Some((sig,body)) = existing { ensure!(sig==signature,"request_id_conflict"); return Ok(serde_json::from_str::<Value>(&body)?); }
        let candidates = v.candidate_ids.iter().map(|id|read(tx,"evaluation_candidates",id)).collect::<Result<Vec<_>>>()?;
        for c in &candidates {
            let owner: Option<String> = tx.query_row("SELECT body FROM integrations WHERE id=?",[field(c,"integration_id")?],|r|r.get(0)).optional()?;
            let owner: Value = serde_json::from_str(&owner.context("integration_not_found")?)?;
            ensure!(owner["revoked"] != true && owner["expires_at"].as_u64().unwrap_or(0)>now(),"integration_not_found");
            ensure!(owner["scenes"].as_array().is_some_and(|scenes|scenes.contains(&suite["scene_id"])) && owner["max_wall_seconds"].as_u64()>=suite["config"]["max_wall_seconds"].as_u64(),"evaluation_scope_mismatch");
        }
        let id=Uuid::new_v4().to_string();
        let body=json!({"id":id,"name":v.name,"candidate_ids":v.candidate_ids,"suite":suite,"repetitions":v.repetitions,"created_at":now(),"runtime_digest":null});
        tx.execute("INSERT INTO evaluation_batches VALUES(?,?,?,?)",params![id,v.request_id,signature,body.to_string()])?;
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
    let p = operator(&s, &h)?;
    let expected = input["expected_attempt"]
        .as_u64()
        .context("invalid_evaluation_attempt")?;
    if expected >= 5 {
        return Err(anyhow!("evaluation_retry_limit").into());
    }
    let (t, _) = trial(&s, &p, &id)?;
    let runs = s.store.runs()?;
    s.store.transaction(|tx| {
        let mut latest = read(tx, "evaluation_trials", &id)?;
        if latest["attempt"].as_u64() == Some(expected + 1) {
            return Ok(());
        }
        ensure!(latest["attempt"] == expected, "evaluation_attempt_conflict");
        let run = current_run(&t, &runs).context("evaluation_not_finished")?;
        ensure!(
            terminal(run) && infrastructure_reason(run),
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
        finish(&f.s, &next, "cancelled", "operator_cancelled");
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
