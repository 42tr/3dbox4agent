use super::*;
use crate::runner::scene_release::Source;
use rusqlite::{params, OptionalExtension};

fn operator(s: &RunService, h: &HeaderMap) -> Result<()> {
    ensure!(principal(s, h)?.operator, "forbidden");
    Ok(())
}

fn stable(value: &Value) -> String {
    let mut v = value.clone();
    v.sort_all_objects();
    hash(&v.to_string())
}

fn fingerprint(compiled: &Value) -> String {
    stable(
        &json!({"draft":compiled["draft"],"world":compiled["world"],"changes":compiled["changes"],
        "derived":compiled["derived"],"objective":compiled["objective"],"verifier":compiled["verifier"],
        "evaluator_sha256":compiled["evaluator_sha256"]}),
    )
}

fn source() -> Result<Arc<Source>> {
    Source::configured()?.context("evaluation_scene_unavailable")
}

async fn compile(draft: &Value) -> Result<Value> {
    let d = Draft::parse(draft)?;
    let mut compiled = source()?.prepare_evaluation(&d.release_id, &d.plan).await?;
    d.check_world(&compiled["world"])?;
    let policies = calibration::strategies(&d);
    let count = d.cases().len() * policies.len();
    ensure!(
        count * d.budget.max_ticks as usize <= 10000,
        "evaluation_calibration_limit"
    );
    compiled["draft"] = serde_json::to_value(&d)?;
    compiled["objective"] = d.brief(&compiled["world"]);
    compiled["verifier"] = json!(VERIFIER);
    compiled["evaluator_sha256"] = json!(evaluator_digest());
    compiled["digest"] = json!(fingerprint(&compiled));
    compiled["cases"] = json!(d.cases());
    compiled["policies"] = json!(policies);
    compiled["total"] = json!(count);
    Ok(compiled)
}

fn request_id(input: &Value) -> Result<&str> {
    let id = field(input, "request_id")?;
    ensure!(!id.is_empty() && id.len() <= 120, "invalid_request_id");
    Ok(id)
}

async fn preflight(State(s): State<RunService>, h: HeaderMap, Json(v): Json<Value>) -> ApiResult {
    operator(&s, &h)?;
    let mut result = compile(&v["draft"]).await?;
    result.as_object_mut().unwrap().remove("world");
    Ok(Json(result))
}

fn job(s: &RunService, id: &str) -> Result<Value> {
    s.store.transaction(|tx| {
        let raw: String = tx
            .query_row(
                "SELECT body FROM evaluation_calibrations WHERE id=?",
                [id],
                |r| r.get(0),
            )
            .context("evaluation_calibration_not_found")?;
        Ok(serde_json::from_str(&raw)?)
    })
}

pub(super) fn save_job(s: &RunService, v: &Value) -> Result<()> {
    s.store.transaction(|tx|{
        let changed=tx.execute("UPDATE evaluation_calibrations SET body=? WHERE id=? AND json_extract(body,'$.status')='running'",
            params![v.to_string(),field(v,"id")?])?;
        ensure!(changed==1,"evaluation_calibration_stopped");
        Ok(())
    })
}

pub(in crate::task_runs) fn recover_calibrations(s: &RunService) -> Result<()> {
    s.store.transaction(|tx|{
        tx.execute("UPDATE evaluation_calibrations SET body=json_set(body,'$.status','failed','$.error','evaluation_calibration_interrupted')
            WHERE json_extract(body,'$.status')='running'",[])?;
        Ok(())
    })
}

async fn start_calibration(
    State(s): State<RunService>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult {
    operator(&s, &h)?;
    let request = request_id(&v)?;
    let sig = stable(&v);
    let existing = s.store.transaction(|tx| {
        let old: Option<(String, String)> = tx
            .query_row(
                "SELECT signature,body FROM evaluation_calibrations WHERE request=?",
                [request],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((prev, raw)) = old {
            ensure!(prev == sig, "request_id_conflict");
            return Ok(Some(serde_json::from_str::<Value>(&raw)?));
        }
        Ok(None)
    })?;
    if let Some(job) = existing {
        return Ok(Json(job));
    }
    let compiled = compile(&v["draft"]).await?;
    ensure_api(
        v["digest"] == compiled["digest"],
        "evaluation_preflight_stale",
    )?;
    let id = Uuid::new_v4().to_string();
    let mut record = json!({"id":id,"digest":compiled["digest"],"total":compiled["total"],
        "completed":0,"created_at":now(),"status":"running","results":[]});
    let previous = s.store.transaction(|tx| {
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO evaluation_calibrations VALUES(?,?,?,?)",
            params![id, request, sig, record.to_string()],
        )?;
        if inserted == 1 {
            return Ok(None);
        }
        let old: Option<(String, String)> = tx
            .query_row(
                "SELECT signature,body FROM evaluation_calibrations WHERE request=?",
                [request],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let (prev, raw) = old.context("evaluation_calibration_busy")?;
        ensure!(prev == sig, "request_id_conflict");
        Ok(Some(serde_json::from_str::<Value>(&raw)?))
    })?;
    if let Some(old) = previous {
        return Ok(Json(old));
    }
    let initial = record.clone();
    tokio::spawn(async move {
        match calibration::run(&s, &mut record, &compiled).await {
            Ok(()) => record["status"] = json!("passed"),
            Err(e) => {
                record["status"] = json!("failed");
                record["error"] = json!(e.to_string());
            }
        }
        record["finished_at"] = json!(now());
        if let Err(e) = save_job(&s, &record) {
            tracing::warn!(error=%e,"could not persist calibration");
        }
    });
    Ok(Json(initial))
}

async fn get_calibration(
    State(s): State<RunService>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    operator(&s, &h)?;
    Ok(Json(job(&s, &id)?))
}

fn ensure_api(ok: bool, code: &str) -> Result<()> {
    ensure!(ok, "{code}");
    Ok(())
}

pub(in crate::task_runs) fn manifest(release: &Value) -> Value {
    let d = &release["draft"];
    json!({"id":release["id"],"protocol":PROTOCOL,"name":d["name"],"scene_id":d["plan"]["scene_id"],
        "source_release_id":d["release_id"],"derived_release_id":release["derived"]["releaseId"],
        "digest":release["digest"],"objective":release["objective"],"created_at":release["created_at"],
        "verifier":release["verifier"],"evaluator_sha256":release["evaluator_sha256"],
        "case_count":rows(&release["cases"]).len(),"runtime_digest":release["runtime_digest"],
        "config":{"dispatch_mode":"external","execution_mode":"agent","physics_mode":"kinematic",
            "max_ticks":d["budget"]["max_ticks"],"max_wall_seconds":d["budget"]["wall_seconds"],"speed":5}})
}

fn version(digest: &str, runtime: &str) -> String {
    format!("exam-{}", hash(&format!("{digest}/{runtime}")))
}

fn stored_release(s: &RunService, id: &str) -> Result<Value> {
    s.store.transaction(|tx| {
        let raw: String = tx
            .query_row(
                "SELECT body FROM evaluation_releases WHERE id=?",
                [id],
                |r| r.get(0),
            )
            .context("evaluation_release_not_found")?;
        let value: Value = serde_json::from_str(&raw)?;
        ensure!(value["id"] == id, "evaluation_version_unavailable");
        Ok(value)
    })
}
fn available(v: &Value) -> bool {
    v["evaluator_sha256"] == evaluator_digest() && v["verifier"] == VERIFIER
}
pub(in crate::task_runs) fn load_release(s: &RunService, id: &str) -> Result<Value> {
    let val = stored_release(s, id)?;
    ensure!(available(&val), "evaluation_version_unavailable");
    let d = Draft::parse(&val["draft"])?;
    ensure!(
        val["digest"] == fingerprint(&val)
            && val["cases"] == json!(d.cases())
            && id == version(field(&val, "digest")?, field(&val, "runtime_digest")?),
        "evaluation_version_unavailable"
    );
    Ok(val)
}

async fn publish(State(s): State<RunService>, h: HeaderMap, Json(v): Json<Value>) -> ApiResult {
    operator(&s, &h)?;
    let request = request_id(&v)?;
    let signature = stable(&v);
    let old: Option<(String, String)> = s.store.transaction(|tx| {
        Ok(tx
            .query_row(
                "SELECT signature,release_id FROM evaluation_publications WHERE request=?",
                [request],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    })?;
    if let Some((sig, id)) = old {
        ensure_api(sig == signature, "request_id_conflict")?;
        return Ok(Json(manifest(&load_release(&s, &id)?)));
    }
    ensure_api(access(&s)?.publish, "evaluation_publication_disabled")?;
    ensure_api(v["confirm_changes"] == true, "evaluation_confirm_changes")?;
    let report = job(&s, field(&v, "calibration_id")?)?;
    ensure_api(
        report["status"] == "passed",
        "evaluation_calibration_required",
    )?;
    let mut release = compile(&v["draft"]).await?;
    ensure_api(
        release["digest"] == v["digest"] && v["digest"] == report["digest"],
        "evaluation_preflight_stale",
    )?;
    let id = version(
        field(&release, "digest")?,
        field(&report, "runtime_digest")?,
    );
    let pin = Uuid::parse_str(&id[5..37]).context("evaluation_pin_failed")?;
    source()?
        .pin_evaluation(field(&release["draft"], "release_id")?, pin)
        .await?;
    release["id"] = json!(id);
    release["calibration_id"] = report["id"].clone();
    release["runtime_digest"] = report["runtime_digest"].clone();
    release["created_at"] = json!(now());
    s.store.transaction(|tx| {
        tx.execute(
            "INSERT OR IGNORE INTO evaluation_releases VALUES(?,?)",
            params![id, release.to_string()],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO evaluation_publications VALUES(?,?,?)",
            params![request, signature, id],
        )?;
        let sig: String = tx.query_row(
            "SELECT signature FROM evaluation_publications WHERE request=?",
            [request],
            |r| r.get(0),
        )?;
        ensure!(sig == signature, "request_id_conflict");
        Ok(())
    })?;
    Ok(Json(manifest(&load_release(&s, &id)?)))
}

async fn releases(State(s): State<RunService>, h: HeaderMap) -> ApiResult {
    operator(&s, &h)?;
    let items = s.store.transaction(|tx| {
        let mut query = tx.prepare("SELECT body FROM evaluation_releases ORDER BY rowid DESC")?;
        let mut result = vec![];
        let mut cursor = query.query([])?;
        while let Some(row) = cursor.next()? {
            let v: Value = serde_json::from_str(row.get_ref(0)?.as_str()?)?;
            let mut entry = manifest(&v);
            if !available(&v) {
                entry["unavailable"] = json!(true);
            }
            if Store::evaluation_blocked(tx, field(&v, "id")?)? {
                entry["blocked"] = json!(true);
            }
            result.push(entry);
        }
        Ok(result)
    })?;
    Ok(Json(json!({"releases":items,"protocol":PROTOCOL})))
}

async fn release(State(s): State<RunService>, h: HeaderMap, Path(id): Path<String>) -> ApiResult {
    operator(&s, &h)?;
    let mut record = stored_release(&s, &id)?;
    if !available(&record) {
        record["unavailable"] = json!(true);
    }
    record.as_object_mut().unwrap().remove("world");
    Ok(Json(record))
}

// Look up the exact scene release, never a display name. This is an operator
// view of assignable work, independent of the private results switch. Do not
// send drafts, case data, verdicts or integration credentials to the panel.
async fn assignments(
    State(s): State<RunService>,
    h: HeaderMap,
    Path(source): Path<String>,
) -> ApiResult {
    operator(&s, &h)?;
    let enabled = access(&s)?.claim;
    let data = s.store.transaction(|tx| {
        let mut query = tx.prepare(
            "SELECT body FROM evaluation_releases WHERE json_extract(body,'$.draft.release_id')=?"
        )?;
        let mut rows = query.query([&source])?;
        let mut found = false;
        let mut usable = false;
        let mut items = Vec::new();
        // Match the current attempt, just as in the Agent trial listing. A
        // paused workspace still allows recovery of already running trials.
        let mut choices = tx.prepare(
            "SELECT b.id,json_extract(b.body,'$.name'),c.id,c.body,
                    count(*) FILTER (WHERE r.id IS NULL),
                    count(*) FILTER (WHERE json_extract(r.body,'$.status') IN ('starting','running','stopping'))
             FROM evaluation_batches b
             JOIN evaluation_trials t ON t.batch=b.id
             JOIN evaluation_candidates c ON c.id=t.candidate
             JOIN integrations i ON i.id=json_extract(c.body,'$.integration_id')
             LEFT JOIN task_runs r ON json_extract(r.body,'$.evaluation.trial_id')=+t.id
                 AND json_extract(r.body,'$.evaluation.attempt')=json_extract(t.body,'$.attempt')
             WHERE json_extract(b.body,'$.suite.id')=?1
               AND json_extract(c.body,'$.settings.evaluation_protocol')=?2
               AND json_extract(c.body,'$.settings.transport')='mcp'
               AND json_extract(i.body,'$.revoked')=0 AND json_extract(i.body,'$.expires_at')>?3
               AND json_extract(i.body,'$.coordinator')=1 AND json_extract(i.body,'$.max_wall_seconds')>=?4
               AND coalesce(json_extract(i.body,'$.evaluation_demo'),0)=0
               AND coalesce(json_extract(i.body,'$.transport_demo'),0)=0
             GROUP BY b.id,c.id ORDER BY b.rowid DESC,c.id"
        )?;
        while let Some(row) = rows.next()? {
            found = true;
            let release: Value = serde_json::from_str(row.get_ref(0)?.as_str()?)?;
            if !available(&release) {
                continue;
            }
            let manifest = manifest(&release);
            let id = field(&manifest, "id")?;
            let allowed = enabled && !Store::evaluation_blocked(tx, id)?;
            usable |= allowed;
            let mut work = choices.query(params![
                id, PROTOCOL, now(), manifest["config"]["max_wall_seconds"].as_u64()
            ])?;
            while let Some(choice) = work.next()? {
                let pending: u64 = choice.get(4)?;
                let running: u64 = choice.get(5)?;
                if running == 0 && (!allowed || pending == 0) {
                    continue;
                }
                let c: Value = serde_json::from_str(choice.get_ref(3)?.as_str()?)?;
                items.push(json!({
                    "scene_id":manifest["scene_id"], "release_id":id, "name":manifest["name"],
                    "batch_id":choice.get::<_,String>(0)?, "batch_name":choice.get::<_,String>(1)?,
                    "candidate_id":choice.get::<_,String>(2)?, "agent_name":c["agent_name"],
                    "agent_version":c["agent_version"], "model":c["model"],
                    "pending":if allowed {pending} else {0}, "running":running, "claim":allowed
                }));
            }
        }
        Ok(json!({"source_release_id":source,"published":found,"claim":enabled,
            "available":usable,"assignments":items}))
    })?;
    Ok(Json(data))
}

pub(in crate::task_runs) fn router() -> Router<RunService> {
    Router::new()
        .route(
            "/evaluations/v1/access",
            get(access::inspect).post(access::configure),
        )
        .route("/evaluations/v1/preflight", post(preflight))
        .route("/evaluations/v1/calibrations", post(start_calibration))
        .route("/evaluations/v1/calibrations/{id}", get(get_calibration))
        .route("/evaluations/v1/releases", get(releases).post(publish))
        .route("/evaluations/v1/assignments/{source}", get(assignments))
        .route("/evaluations/v1/releases/{id}", get(release))
        .route("/evaluations/v1/runs/{id}/evidence", get(reports::evidence))
}
