//! Transactional run state and durable event cursors. One writer process per DB.
use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    sync::{Arc, Mutex},
};

pub fn write_artifact(path: &Path, bytes: &[u8]) -> Result<()> {
    Ok(crate::artifact::atomic_write(path, bytes)?)
}

/// For a pre-deploy check inside the existing container. Do not initialize
/// a database, migrate, write state or return task IDs and credentials.
pub fn deployment_status(path: &Path) -> Result<Value> {
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(std::time::Duration::from_secs(3))?;
    // Runner moves terminal jobs to runner_history in the same transaction.
    let (running, waiting, jobs) = db.query_row(
        "SELECT
           (SELECT count(*) FROM task_runs INDEXED BY task_runs_active_owner
             WHERE json_extract(body,'$.status') IN ('starting','running','stopping')),
           (SELECT count(*) FROM task_invitations
             WHERE revoked=0 AND access_hash IS NULL AND expires_at>?1),
           (SELECT count(*) FROM control_meta m, json_each(m.value,'$.runs')
             WHERE m.key='runner_state')",
        [crate::task_runs::now()],
        |r| Ok((r.get::<_, u64>(0)?, r.get::<_, u64>(1)?, r.get::<_, u64>(2)?)),
    )?;
    Ok(json!({"active_runs":running,"waiting_invitations":waiting,"runner_jobs":jobs}))
}

#[derive(Clone)]
pub struct Store(Arc<Mutex<Connection>>);

pub struct StepCheckpoint<'a> {
    pub tool: &'a str,
    pub request: &'a str,
    pub command: &'a Value,
}

pub struct ControlCommand<'a> {
    pub tool: &'a str,
    pub request: &'a str,
    pub signature: &'a str,
    pub actor: &'a str,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        fs::create_dir_all(path)?;
        let file = path.join("control.sqlite3");
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
            fs::OpenOptions::new()
                .create(true)
                .append(true)
                .mode(0o600)
                .open(&file)?;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o600))?;
        }
        let db = Connection::open(file)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
          CREATE TABLE IF NOT EXISTS control_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS task_runs(id TEXT PRIMARY KEY,owner TEXT NOT NULL,request TEXT NOT NULL,signature TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(owner,request));
          CREATE INDEX IF NOT EXISTS task_runs_owner ON task_runs(owner);
          CREATE INDEX IF NOT EXISTS task_runs_request ON task_runs(request);
          CREATE INDEX IF NOT EXISTS task_runs_baselines ON task_runs(json_extract(body,'$.config.experiment.id'))
            WHERE json_extract(body,'$.config.experiment.controller')='nearest'
              AND json_extract(body,'$.status')='completed'
              AND json_extract(body,'$.experiment_score.interrupted')=1;
          CREATE INDEX IF NOT EXISTS task_runs_active_owner ON task_runs(owner) WHERE json_extract(body,'$.status') IN ('starting','running','stopping');
          CREATE UNIQUE INDEX IF NOT EXISTS task_runs_evaluation_attempt
            ON task_runs(json_extract(body,'$.evaluation.trial_id'),json_extract(body,'$.evaluation.attempt'))
            WHERE json_extract(body,'$.evaluation.trial_id') IS NOT NULL;
          CREATE TABLE IF NOT EXISTS run_events(run TEXT NOT NULL,seq INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(run,seq));
          CREATE TABLE IF NOT EXISTS run_commands(run TEXT NOT NULL,tool TEXT NOT NULL,request TEXT NOT NULL,signature TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(run,tool,request));
          CREATE INDEX IF NOT EXISTS run_commands_pending ON run_commands(run)
            WHERE json_extract(body,'$.status')='pending';
          CREATE TABLE IF NOT EXISTS integrations(id TEXT PRIMARY KEY,hash TEXT NOT NULL UNIQUE,body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS task_invitations(
            id TEXT PRIMARY KEY,code_hash TEXT NOT NULL UNIQUE,access_hash TEXT UNIQUE,
            created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,
            origin TEXT NOT NULL,scene_hash TEXT NOT NULL,input TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS task_invitations_created ON task_invitations(created_at);
          CREATE TABLE IF NOT EXISTS task_invitation_resumes(
            run TEXT PRIMARY KEY,code_hash TEXT NOT NULL UNIQUE,expires_at INTEGER NOT NULL,
            claimed INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE IF NOT EXISTS task_scene_prompts(
            request TEXT PRIMARY KEY,created_at INTEGER NOT NULL,input TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS evaluation_suites(id TEXT PRIMARY KEY,body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS evaluation_releases(id TEXT PRIMARY KEY,body TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS evaluation_releases_source ON evaluation_releases(json_extract(body,'$.draft.release_id'));
          CREATE INDEX IF NOT EXISTS evaluation_invalid_releases ON task_runs(json_extract(body,'$.assessment.release_id'))
            WHERE json_extract(body,'$.result.verdict')='invalid_case';
          CREATE TABLE IF NOT EXISTS evaluation_publications(request TEXT PRIMARY KEY,signature TEXT NOT NULL,release_id TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS evaluation_calibrations(id TEXT PRIMARY KEY,request TEXT NOT NULL UNIQUE,signature TEXT NOT NULL,body TEXT NOT NULL);
          CREATE UNIQUE INDEX IF NOT EXISTS one_active_calibration ON evaluation_calibrations(json_extract(body,'$.status')) WHERE json_extract(body,'$.status')='running';
          CREATE TABLE IF NOT EXISTS evaluation_candidates(id TEXT PRIMARY KEY,body TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS evaluation_candidates_owner ON evaluation_candidates(json_extract(body,'$.integration_id'));
          CREATE TABLE IF NOT EXISTS evaluation_batches(id TEXT PRIMARY KEY,request TEXT NOT NULL UNIQUE,signature TEXT NOT NULL,body TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS evaluation_batches_suite ON evaluation_batches(json_extract(body,'$.suite.id'));
          CREATE TABLE IF NOT EXISTS evaluation_trials(id TEXT PRIMARY KEY,batch TEXT NOT NULL,candidate TEXT NOT NULL,body TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS evaluation_trials_batch ON evaluation_trials(batch);
          CREATE INDEX IF NOT EXISTS evaluation_trials_batch_candidate ON evaluation_trials(batch,candidate);
          CREATE INDEX IF NOT EXISTS evaluation_trials_candidate ON evaluation_trials(candidate);
          CREATE TABLE IF NOT EXISTS evaluation_usage(trial TEXT PRIMARY KEY,body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS evaluation_execution_reports(trial TEXT NOT NULL,attempt INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(trial,attempt));
          INSERT OR IGNORE INTO control_meta VALUES('schema_version','1');")?;
        Ok(Self(Arc::new(Mutex::new(db))))
    }

    pub(crate) fn transaction<T>(&self, operation: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let result = operation(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn get_meta(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .query_row("SELECT value FROM control_meta WHERE key=?", [key], |r| {
                r.get(0)
            })
            .optional()?)
    }
    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        self.0.lock().unwrap().execute("INSERT INTO control_meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![key,value])?;
        Ok(())
    }
    pub fn run(&self, id: &str) -> Result<Value> {
        let raw = run_body(&self.0.lock().unwrap(), id).context("run_not_found")?;
        Ok(serde_json::from_str(&raw)?)
    }
    fn query_values(&self, sql: &str, params: impl rusqlite::Params) -> Result<Vec<Value>> {
        let db = self.0.lock().unwrap();
        let mut query = db.prepare_cached(sql)?;
        let rows = query.query_map(params, |r| r.get::<_, String>(0))?;
        rows.map(|r| Ok(serde_json::from_str(&r?)?)).collect()
    }
    pub fn runs(&self) -> Result<Vec<Value>> {
        self.query_values("SELECT body FROM task_runs ORDER BY rowid DESC", [])
    }
    pub(crate) fn runs_by_owner(&self, owner: &str) -> Result<Vec<Value>> {
        self.query_values("SELECT body FROM task_runs WHERE owner=? ORDER BY rowid DESC", [owner])
    }
    /// Cursor IDs are resolved in the caller's scope. Seek by insertion order
    /// instead of skipping N rows, so concurrent inserts cannot shift a page.
    pub(crate) fn run_page(
        &self,
        owner: Option<&str>,
        before: Option<&str>,
        count: usize,
    ) -> Result<Vec<Value>> {
        let db = self.0.lock().unwrap();
        let boundary = match before {
            None => i64::MAX,
            Some(id) => db.query_row(
                "SELECT rowid FROM task_runs WHERE id=?1 AND
                 (?2 IS NULL OR (owner=?2 AND json_extract(body,'$.owner_id')=?2))",
                params![id, owner], |r| r.get(0),
            ).optional()?.context("invalid_run_cursor")?,
        };
        // Separate the two query plans so SQLite can seek on the owner index.
        // Check the body ownership too, before LIMIT, including imported runs.
        let scope = if owner.is_some() {
            "AND owner=?3 AND json_extract(body,'$.owner_id')=?3"
        } else {
            ""
        };
        let mut q = db.prepare_cached(&format!(
            "SELECT id, json_extract(body,'$.objective.instruction'),
                CASE WHEN ?3 IS NOT NULL AND json_type(body,'$.assessment')='object'
                     THEN NULL ELSE json_extract(body,'$.owner_label') END,
                json_extract(body,'$.status'), json_extract(body,'$.phase'), json_extract(body,'$.tick'),
                json_extract(body,'$.config.maze_mode'), json_extract(body,'$.config.maze_difficulty'),
                json_extract(body,'$.config.seed')
             FROM task_runs WHERE rowid < ?1 {scope} ORDER BY rowid DESC LIMIT ?2"
        ))?;
        let rows = q.query_map(params![boundary, count, owner], |r| {
            let mut item = json!({
                "run_id": r.get::<_, String>(0)?,
                "objective": {"instruction": r.get::<_, Option<String>>(1)?},
                "status": r.get::<_, String>(3)?,
                "phase": r.get::<_, String>(4)?,
                "tick": r.get::<_, Option<i64>>(5)?,
            });
            if let Some(label) = r.get::<_, Option<String>>(2)? {
                item["owner_label"] = label.into();
            }
            // Let operators distinguish exploration runs with identical objectives.
            // The integration listing stays unchanged and carries no scene data.
            if owner.is_none() && r.get::<_, Option<String>>(6)?.as_deref() == Some("explore") {
                item["config"] = json!({
                    "maze_mode":"explore",
                    "maze_difficulty":r.get::<_, Option<String>>(7)?.as_deref().unwrap_or("easy"),
                    "seed":r.get::<_, Option<u32>>(8)?,
                });
            }
            Ok(item)
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
    pub(crate) fn latest_baseline(
        &self,
        experiment: &str,
        matches: impl Fn(&Value) -> bool,
    ) -> Result<Option<Value>> {
        let db = self.0.lock().unwrap();
        let mut query = db.prepare_cached(
            "SELECT body FROM task_runs
             WHERE json_extract(body,'$.config.experiment.id')=?1
               AND json_extract(body,'$.config.experiment.controller')='nearest'
               AND json_extract(body,'$.status')='completed'
               AND json_extract(body,'$.experiment_score.interrupted')=1
             ORDER BY rowid DESC",
        )?;
        let mut rows = query.query([experiment])?;
        while let Some(row) = rows.next()? {
            let run = serde_json::from_str(row.get_ref(0)?.as_str()?)?;
            if matches(&run) {
                return Ok(Some(run));
            }
        }
        Ok(None)
    }
    pub fn active_runs(&self) -> Result<Vec<Value>> {
        // Without an index hint SQLite may prefer a rowid scan to sorting the few
        // live rows, parsing every archived JSON body on every sweeper tick.
        self.query_values(
            "SELECT body FROM task_runs INDEXED BY task_runs_active_owner
             WHERE json_extract(body,'$.status') IN ('starting','running','stopping')
             ORDER BY rowid DESC",
            [],
        )
    }
    /// A faulty case retires the entire immutable definition. History stays
    /// readable, and re-claiming an existing attempt still works.
    pub(crate) fn evaluation_blocked(tx: &Transaction<'_>, release_id: &str) -> Result<bool> {
        Ok(tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM task_runs WHERE
            json_extract(body,'$.result.verdict')='invalid_case'
            AND json_extract(body,'$.assessment.release_id')=?1)",
            [release_id],
            |r| r.get(0),
        )?)
    }
    pub fn create(
        &self,
        run: Value,
        owner: &str,
        request: &str,
        signature: &str,
        max_concurrency: u64,
    ) -> Result<(Value, bool)> {
        self.create_guarded(run, owner, request, signature, max_concurrency, |_| Ok(()))
    }
    /// Check a single-use authorization in the same transaction as the run
    /// insert, including when replaying a previously accepted request.
    pub(crate) fn create_guarded(
        &self,
        mut run: Value,
        owner: &str,
        request: &str,
        signature: &str,
        max_concurrency: u64,
        authorize: impl FnOnce(&Transaction<'_>) -> Result<()>,
    ) -> Result<(Value, bool)> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        authorize(&tx)?;
        let old: Option<(String, String)> = tx
            .query_row(
                "SELECT body,signature FROM task_runs WHERE owner=? AND request=?",
                params![owner, request],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((body, hash)) = old {
            anyhow::ensure!(hash == signature, "request_id_conflict");
            return Ok((serde_json::from_str(&body)?, false));
        }
        if let Some(release_id) = run["assessment"]["release_id"].as_str() {
            anyhow::ensure!(
                !Self::evaluation_blocked(&tx, release_id)?,
                "evaluation_release_blocked"
            );
        }
        let active: u64 = tx.query_row(
            "SELECT COUNT(*) FROM task_runs WHERE owner=? AND json_extract(body,'$.status') IN ('starting','running','stopping')",
            [owner],
            |r| r.get(0),
        )?;
        anyhow::ensure!(active < max_concurrency, "run_concurrency_limit");
        append(&tx, &mut run, "run.created", json!({}))?;
        tx.execute(
            "INSERT INTO task_runs VALUES(?,?,?,?,?)",
            params![
                run["run_id"].as_str(),
                owner,
                request,
                signature,
                run.to_string()
            ],
        )?;
        tx.commit()?;
        Ok((run, true))
    }
    pub fn edit(
        &self,
        id: &str,
        change: impl FnOnce(&mut Value) -> Result<()>,
        kind: &str,
        payload: Value,
    ) -> Result<Value> {
        self.edit_event(id, kind, None, |run| {
            change(run)?;
            Ok(payload)
        })
    }

    /// Compute the event delta from exactly the same row as the state update.
    pub fn edit_event(
        &self,
        id: &str,
        kind: &str,
        checkpoint: Option<StepCheckpoint<'_>>,
        change: impl FnOnce(&mut Value) -> Result<Value>,
    ) -> Result<Value> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let mut run: Value = serde_json::from_str(&run_body(&tx, id)?)?;
        let payload = change(&mut run)?;
        // A permanent confirmation failure must not remain a live retry
        // after its run closes. Retain the original request and receipt prefix.
        if kind == "run.stopping" && run["reason"] == "command_confirmation_failed" {
            tx.execute("UPDATE run_commands SET body=json_set(body,
                '$.status','failed','$.error','command_confirmation_failed')
                WHERE run=? AND json_extract(body,'$.status')='pending'", [id])?;
            run.as_object_mut().unwrap().remove("pending_command");
        }
        // The receipt and observed World progress survive a crash together.
        if let Some(step) = checkpoint {
            let changed = tx.prepare_cached("UPDATE run_commands SET body=?1
                 WHERE run=?2 AND tool=?3 AND request=?4 AND signature=?5
                   AND json_extract(body,'$.status')='pending'")?
                .execute(params![step.command.to_string(), id, step.tool, step.request,
                    step.command["signature"].as_str()])?;
            anyhow::ensure!(changed == 1, "command_checkpoint_conflict");
        }
        if !kind.is_empty() {
            append(&tx, &mut run, kind, payload)?;
        }
        save_run(&tx, id, &run)?;
        tx.commit()?;
        Ok(run)
    }
    pub fn command(&self, id: &str, tool: &str, request: &str) -> Result<Option<Value>> {
        read_command(&self.0.lock().unwrap(), id, tool, request)
    }
    pub fn pending(&self, id: &str) -> Result<Vec<Value>> {
        let db = self.0.lock().unwrap();
        let mut q = db.prepare_cached("SELECT tool,request,body FROM run_commands INDEXED BY run_commands_pending WHERE run=? AND json_extract(body,'$.status')='pending'")?;
        let rows = q.query_map([id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        rows.map(|r| {
            let (t, id, b) = r?;
            Ok(json!({"tool":t,"request_id":id,"command":serde_json::from_str::<Value>(&b)?}))
        })
        .collect()
    }
    // Local control transitions and their idempotent results commit together.
    pub fn control_command(
        &self,
        id: &str,
        command: ControlCommand<'_>,
        change: impl FnOnce(&mut Value) -> Result<()>,
        project: impl FnOnce(&Value) -> Value,
    ) -> Result<Value> {
        let ControlCommand {
            tool,
            request,
            signature,
            actor,
        } = command;
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        if let Some(c) = read_command(&tx, id, tool, request)? {
            anyhow::ensure!(c["signature"] == signature, "request_id_conflict");
            if c["status"] == "completed" {
                return Ok(c["result"].clone());
            }
        }
        let mut run: Value = serde_json::from_str(&run_body(&tx, id)?)?;
        change(&mut run)?;
        for kind in ["run.interrupted", "tool.completed"] {
            append(&tx, &mut run, kind, json!({"tool":tool,"request_id":request,"actor_id":actor}))?;
        }
        let result = project(&run);
        let cmd = json!({"signature":signature,"status":"completed","result":result});
        tx.execute("INSERT INTO run_commands VALUES(?,?,?,?,?) ON CONFLICT(run,tool,request) DO UPDATE SET body=excluded.body",params![id,tool,request,signature,cmd.to_string()])?;
        save_run(&tx, id, &run)?;
        tx.commit()?;
        Ok(result)
    }
    pub fn write_command(
        &self,
        id: &str,
        tool: &str,
        request: &str,
        command: &Value,
        kind: &str,
        payload: Value,
    ) -> Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        if let Some(previous) = read_command(&tx, id, tool, request)? {
            anyhow::ensure!(
                previous["signature"] == command["signature"],
                "request_id_conflict"
            );
            if previous["status"] == "completed" {
                return Ok(());
            }
        }
        tx.execute("INSERT INTO run_commands VALUES(?,?,?,?,?) ON CONFLICT(run,tool,request) DO UPDATE SET body=excluded.body",params![id,tool,request,command["signature"].as_str(),command.to_string()])?;
        // A step checkpoint changes only the durable receipt. Rewriting the
        // scene, maze trail and all task_runs expression indexes here is costly.
        if kind.is_empty() {
            tx.commit()?;
            return Ok(());
        }
        let mut run: Value = serde_json::from_str(&run_body(&tx, id)?)?;
        if kind == "tool.started" && payload["automatic"] != true {
            run["last_active"] = json!(crate::task_runs::now());
        }
        if kind == "tool.completed" {
            if tool == "box_record_note" {
                append(
                    &tx,
                    &mut run,
                    "agent.note",
                    json!({"kind":command["input"]["kind"],"text":command["input"]["text"],"request_id":request,"actor_id":command["actor_id"]}),
                )?;
            }
        }
        if command["status"] != "pending" && run["status"] == "running"
            && (run["phase"] == "advancing" || (run["phase"] == "reconciling"
                && run["pending_command"]["tool"] == tool
                && run["pending_command"]["request_id"] == request))
        {
            run["phase"] = json!("waiting_for_agent");
            run.as_object_mut().unwrap().remove("pending_command");
        }
        append(&tx, &mut run, kind, payload)?;
        save_run(&tx, id, &run)?;
        tx.commit()?;
        Ok(())
    }
    pub fn events(&self, id: &str, after: u64, limit: u64) -> Result<Vec<Value>> {
        self.query_values("SELECT body FROM run_events WHERE run=? AND seq>? ORDER BY seq LIMIT ?", params![id, after, limit])
    }
    pub fn enroll_integration(&self, id: &str, hash: &str, body: &Value, now: u64) -> Result<()> {
        self.transaction(|tx| {
            // Demo identities are disposable. Run ownership and archives live on
            // the run itself. Keep normal integrations, including revoked ones.
            tx.execute(
                "DELETE FROM integrations WHERE (json_extract(body,'$.transport_demo') = 1
                 OR json_extract(body,'$.evaluation_demo') = 1)
                 AND (json_extract(body,'$.revoked') = 1 OR json_extract(body,'$.expires_at') <= ?)",
                [now],
            )?;
            let count: u64 = tx.query_row("SELECT COUNT(*) FROM integrations", [], |r| r.get(0))?;
            anyhow::ensure!(count < 64, "integration_limit");
            tx.execute(
                "INSERT INTO integrations VALUES(?,?,?)",
                params![id, hash, body.to_string()],
            )?;
            Ok(())
        })
    }
    pub fn put_integration(&self, id: &str, hash: &str, body: &Value) -> Result<()> {
        self.0.lock().unwrap().execute("INSERT INTO integrations VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,body=excluded.body",params![id,hash,body.to_string()])?;
        Ok(())
    }
    pub fn integrations(&self) -> Result<Vec<(String, Value)>> {
        let db = self.0.lock().unwrap();
        let mut q = db.prepare("SELECT hash,body FROM integrations")?;
        let rows = q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        rows.map(|r| {
            let (h, b) = r?;
            Ok((h, serde_json::from_str(&b)?))
        })
        .collect()
    }
}

fn run_body(db: &Connection, id: &str) -> rusqlite::Result<String> {
    db.query_row("SELECT body FROM task_runs WHERE id=?", [id], |r| r.get(0))
}

fn save_run(tx: &Transaction<'_>, id: &str, run: &Value) -> Result<()> {
    tx.execute("UPDATE task_runs SET body=? WHERE id=?", params![run.to_string(), id])?;
    Ok(())
}

fn read_command(db: &Connection, id: &str, tool: &str, request: &str) -> Result<Option<Value>> {
    let raw = db.query_row(
        "SELECT body FROM run_commands WHERE run=? AND tool=? AND request=?",
        params![id, tool, request], |r| r.get::<_, String>(0),
    ).optional()?;
    raw.map(|s| Ok(serde_json::from_str(&s)?)).transpose()
}

fn append(tx: &Transaction<'_>, run: &mut Value, kind: &str, payload: Value) -> Result<()> {
    if payload["actor_id"] == run["owner_id"] && payload["automatic"] != true {
        let milestone = match kind {
            "tool.observed" => Some("first_observed_at"),
            "tool.started" if payload["tool"] != "box_observe" => Some("first_command_at"),
            _ => None,
        };
        if let Some(key) = milestone.filter(|key| run[*key].is_null()) {
            run[key] = json!(crate::task_runs::now());
            tracing::info!(run_id = run["run_id"].as_str(), milestone = key,
                elapsed_s = crate::task_runs::now().saturating_sub(run["created_at"].as_u64().unwrap_or(0)),
                "agent progress");
        }
    }
    let seq = run["event_cursor"].as_u64().unwrap_or(0) + 1;
    let event = json!({"schema_version":1,"run_id":run["run_id"],"seq":seq,"kind":kind,
        "source":if kind=="agent.note"{"external_agent"}else if kind=="world.updated"{"world"}else{"control"},
        "actor_id":payload.get("actor_id").filter(|v|v.is_string()).cloned().unwrap_or_else(||if kind=="run.created"{run["owner_id"].clone()}else{json!("control")}),
        "world_session_id":run["session"]["id"],"world_revision":run["world_revision"],"tick":run["tick"],
        "occurred_at_ms":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis() as u64,"payload":payload});
    tx.execute(
        "INSERT INTO run_events VALUES(?,?,?)",
        params![run["run_id"].as_str(), seq, event.to_string()],
    )?;
    run["event_cursor"] = json!(seq);
    Ok(())
}
