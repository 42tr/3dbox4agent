use super::super::{managed::Runs, storage::timestamp};
use super::{
    fields,
    flight::{Flight, Status},
    history::Envelope,
    request_key, Training, ENGINE, SAFE,
};
use crate::common::*;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub struct Session {
    pub id: String,
    pub token: String,
    pub run: Flight,
    pub clock: &'static str,
    pub attempt: String,
    pub started: bool,
    pub recording: bool,
    pub page_scoped: bool,
    pub touched: Instant,
    pub retired: Option<&'static str>,
    pub created: String,
    pub reference: Value,
    pub deleted: bool,
    baseline: Value,
    requests: HashMap<String, String>,
    sequence: Option<u64>,
    saved_revision: Option<u64>,
    checkpoint: Option<Instant>,
    saved_at: Option<String>,
    finalized: bool,
    history_error: Option<&'static str>,
    pub(super) history_revision: u64,
    lifecycle: Option<(Status, Option<String>)>,
}
impl Session {
    pub fn new(run: Flight, baseline: Value, reference: Value, input: &Value) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            token: token(),
            clock: if input["clock"] == "manual" {
                "manual"
            } else {
                "realtime"
            },
            attempt: Uuid::new_v4().to_string(),
            created: timestamp(&Value::Null),
            started: false,
            recording: input["record"] == true,
            page_scoped: input["pageScoped"] == true,
            touched: Instant::now(),
            retired: None,
            run,
            reference,
            baseline,
            requests: HashMap::new(),
            sequence: None,
            saved_revision: None,
            checkpoint: None,
            saved_at: None,
            finalized: false,
            history_error: None,
            deleted: false,
            history_revision: 0,
            lifecycle: None,
        }
    }
    pub fn authorize(&self, credential: &str) -> Api<()> {
        if !same(credential, &self.token) {
            return Err(auth_error());
        }
        Ok(())
    }
    pub fn live(&self) -> bool {
        self.recording && self.started && !self.deleted
    }
    fn source(&self) -> &'static str {
        if !self.reference.is_null() {
            "saved"
        } else if self.run.course.raw.get("editableDraft").is_some() {
            "draft"
        } else {
            "preset"
        }
    }
    fn summary(&self, finalized: bool, reason: &str) -> Value {
        let c = &self.run.course;
        let state = self.run.snapshot();
        let outcome = if self.run.state.status.terminal() {
            s(&state["status"])
        } else if !finalized {
            "paused"
        } else if reason == "cancelled" {
            "cancelled"
        } else {
            "interrupted"
        };
        let mut summary = select(
            &state,
            &[
                "elapsed",
                "collisions",
                "misses",
                "wrongDirection",
                "wrongOrder",
            ],
        );
        extend(
            &mut summary,
            json!({"courseName":c.raw["name"],"courseId":c.raw["id"],"courseVersion":c.raw["version"],
            "courseHash":c.digest,"courseReference":self.reference,"courseSource":self.source(),
            "passed":state["next"],"total":state["progress"],"mode":self.run.mode(),"outcome":outcome,"engineHash":ENGINE}),
        );
        if !reason.is_empty() {
            summary["reason"] = reason.into()
        }
        if let Some(d) = c.raw.get("difficulty") {
            summary["difficulty"] = d.clone()
        }
        if let Some(score) = self.run.score() {
            summary["score"] = score
        }
        summary
    }
    pub fn memory(&self) -> Value {
        let mut v = self.summary(false, "");
        let terminal = self.run.state.status.terminal();
        extend(
            &mut v,
            json!({"id":self.attempt,"createdAt":self.created,"updatedAt":self.saved_at.as_ref().unwrap_or(&self.created),
            "revision":self.history_revision,"finalized":self.finalized,"inUse":true,"active":!terminal,
            "resumable":!terminal&&!self.finalized,"error":self.history_error}),
        );
        v
    }
    pub fn describe(&self) -> Value {
        let mut v = json!({"engineHash":ENGINE,"physics":self.run.physics(),"sessionId":self.id,"courseHash":self.run.course.digest,
            "clock":self.clock,"baseline":self.baseline,"courseReference":self.reference,
            "history":{"enabled":self.recording,"id":self.started.then_some(&self.attempt),"savedAt":self.saved_at,"finalized":self.finalized,"error":self.history_error,"deleted":self.deleted},
            "state":self.run.snapshot(),"events":&self.run.events[self.run.events.len().saturating_sub(60)..]});
        if let Some(score) = self.run.score() {
            v["score"] = score
        }
        v
    }
    pub fn credentials(&self) -> Value {
        let mut v = self.describe();
        v["token"] = self.token.clone().into();
        v["course"] = self.run.course.raw.clone();
        v
    }
    pub fn report(&self) -> Value {
        let mut v = self.run.report();
        extend(
            &mut v,
            json!({"engineHash":ENGINE,"courseReference":self.reference,"courseSource":self.source()}),
        );
        if self.started && self.recording {
            v["history"] =
                json!({"id":self.attempt,"createdAt":self.created,"savedAt":self.saved_at})
        }
        v
    }
    pub fn pause(&mut self) {
        if self.run.state.status.moving() {
            let _ = self.run.command(json!({"type":"pause"}));
        }
    }
    pub fn persist(
        &mut self,
        service: &Training,
        force: bool,
        finalize: bool,
        reason: &str,
    ) -> Api<()> {
        if !self.live() || self.finalized {
            return Ok(());
        }
        if !force
            && (self.history_error.is_some()
                || self.saved_revision == Some(self.run.state.revision)
                || self
                    .checkpoint
                    .is_some_and(|t| t.elapsed() < service.checkpoint))
        {
            return Ok(());
        }
        self.checkpoint = Some(Instant::now());
        let terminal = self.run.state.status.terminal();
        let reason = match self.run.state.status {
            Status::Completed => "completed",
            Status::Failed => "failed",
            _ => reason,
        };
        let body = Envelope {
            format: "3dbox-drone-checkpoint-v1",
            clock: self.clock,
            engine_hash: ENGINE,
            course_hash: &self.run.course.digest,
            course_reference: &self.reference,
            course_source: self.source(),
            runtime: self.run.checkpoint(),
        };
        let row = self.summary(finalize || terminal, reason);
        match service.history()?.save(
            &self.attempt,
            &self.created,
            &body,
            &row,
            finalize || terminal,
        ) {
            Ok((rev, time, finalized)) => {
                self.saved_at = Some(time);
                self.saved_revision = Some(self.run.state.revision);
                self.finalized = finalized;
                self.history_revision = rev;
                self.history_error = None;
                Ok(())
            }
            Err(e) => {
                let code = if e.code() == "history_full" {
                    "history_full"
                } else {
                    "history_save_failed"
                };
                self.history_error = Some(code);
                self.pause();
                Err(err(503, code))
            }
        }
    }
    // Only write a lifecycle record when an operator-visible state changes.
    pub fn update(&mut self, runs: &Runs) -> Api<()> {
        let status = self.run.state.status;
        let attempt = self.started.then(|| self.attempt.clone());
        let event = (status, attempt);
        if self.lifecycle.as_ref() == Some(&event) && self.retired.is_none() {
            return Ok(());
        }
        let mut record = json!({"id":self.id,"kind":"drone-training","status":status,"historyId":event.1,
            "courseName":self.run.course.raw["name"],"courseHash":self.run.course.digest,
            "capabilities":["pause","resume","cancel"],"reportPath":event.1.as_ref().map(|id|format!("/training/v1/attempts/{id}/report"))});
        if let Some(reason) = self.retired {
            if !status.terminal() || reason == "cancelled" {
                record["status"] = reason.into()
            }
            record["reason"] = reason.into()
        }
        runs.save(record)?;
        self.lifecycle = Some(event);
        Ok(())
    }
    pub fn manage(&mut self, service: &Training, command: &str) -> Api<Value> {
        if command == "cancel" {
            self.pause();
            self.persist(service, true, true, "cancelled")?;
            self.retired = Some("cancelled");
            return Ok(json!({"status":"cancelled"}));
        }
        self.run.command(json!({"type":command}))?;
        let _ = self.persist(service, true, false, command);
        Ok(json!({"status":self.run.state.status}))
    }
    pub fn recover(&mut self, service: &Training) -> Api<()> {
        if self.finalized || self.run.state.status.terminal() {
            return Err(conflict("attempt_finished"));
        }
        self.pause();
        self.run.recover()?;
        self.token = token();
        self.requests.clear();
        self.sequence = None;
        self.touched = Instant::now();
        self.saved_revision = None;
        self.history_error = None;
        self.checkpoint = None;
        self.started = true;
        self.recording = true;
        let _ = self.persist(service, true, false, "recovered");
        Ok(())
    }
    pub fn needs_tick(&self, service: &Training) -> bool {
        self.expired(service.ttl)
            || self.clock == "realtime" && self.run.state.status.moving()
            || self.live()
                && !self.finalized
                && self.history_error.is_none()
                && self.saved_revision != Some(self.run.state.revision)
    }
    fn expired(&self, ttl: Duration) -> bool {
        self.touched.elapsed()
            > if self.page_scoped {
                ttl.min(Duration::from_secs(120))
            } else {
                ttl
            }
    }
    pub fn tick(&mut self, service: &Training) -> Api<()> {
        if self.expired(service.ttl) {
            self.pause();
            if self.persist(service, true, false, "expired").is_ok() {
                self.retired = Some("suspended")
            } else {
                self.touched = Instant::now()
            }
            return Ok(());
        }
        if self.clock == "realtime" {
            if self.recording && self.touched.elapsed() > service.lease {
                self.pause();
                let _ = self.persist(service, false, false, "connection_lost");
            } else if self.history_error.is_none() {
                self.run.step()?
            }
        }
        if self.history_error.is_none() {
            let _ = self.persist(
                service,
                self.run.state.status.terminal(),
                false,
                "checkpoint",
            );
        }
        Ok(())
    }
    pub fn command(&mut self, service: &Training, input: &Value, steps: bool) -> Api<Value> {
        if steps {
            fields(input, &["requestId", "episode", "count"])?
        } else {
            fields(
                input,
                &[
                    "requestId",
                    "episode",
                    "type",
                    "input",
                    "enabled",
                    "sequence",
                ],
            )?
        }
        let key = s(&input["requestId"]);
        if !request_key(key) {
            return Err(bad("invalid_request_id"));
        }
        let episode = u(&input["episode"]);
        if episode == 0 {
            return Err(bad("invalid_episode"));
        }
        let fingerprint = hash(encode(input));
        if let Some(old) = self.requests.get(key) {
            if *old != fingerprint {
                return Err(conflict("request_id_conflict"));
            }
            return Ok(self.describe());
        }
        if episode != self.run.state.episode {
            return Err(conflict("stale_episode"));
        }
        if self.requests.len() >= 4096 {
            return Err(err(429, "command_limit"));
        }
        let kind = s(&input["type"]);
        if steps {
            if self.clock != "manual" {
                return Err(conflict("manual_clock_required"));
            }
            let count = u(&input["count"]);
            if !(1..=1000).contains(&count) {
                return Err(bad("invalid_step_count"));
            }
            for _ in 0..count {
                if self.history_error.is_some() || !self.run.state.status.moving() {
                    break;
                }
                self.run.step()?;
            }
        } else {
            let mut cmd = json!({"type":kind});
            if kind == "control" {
                fields(&input["input"], &["forward", "right", "up", "yaw", "slow"])?;
                let sequence = input["sequence"]
                    .as_u64()
                    .filter(|&v| v <= SAFE)
                    .ok_or_else(|| bad("invalid_sequence"))?;
                if self.sequence.is_some_and(|v| sequence <= v) {
                    let mut v = self.describe();
                    v["ignored"] = true.into();
                    return Ok(v);
                }
                cmd["input"] = input["input"].clone()
            }
            if kind == "baseline" {
                if !input["enabled"].is_boolean() {
                    return Err(bad("invalid_baseline"));
                }
                if input["enabled"] == true && self.baseline["available"] != true {
                    return Err(conflict("baseline_unavailable"));
                }
                cmd["enabled"] = input["enabled"].clone()
            }
            if kind != "save" {
                if self.history_error.is_some() && !matches!(kind, "hover" | "pause" | "reset") {
                    return Err(conflict("history_save_pending"));
                }
                if kind == "reset" {
                    self.persist(service, true, true, "reset")?
                }
                self.run.command(cmd)?;
                match kind {
                    "start" => self.started = true,
                    "control" => self.sequence = input["sequence"].as_u64(),
                    "reset" => {
                        self.sequence = None;
                        self.requests.clear();
                        self.started = false;
                        self.attempt = Uuid::new_v4().to_string();
                        self.created = timestamp(&Value::Null);
                        self.saved_revision = None;
                        self.saved_at = None;
                        self.finalized = false;
                        self.history_error = None;
                        self.deleted = false;
                        self.history_revision = 0;
                    }
                    _ => (),
                }
            }
        }
        self.requests.insert(key.to_owned(), fingerprint);
        let _ = self.persist(service, steps || kind != "control", false, "checkpoint");
        Ok(self.describe())
    }
    pub fn remove(&mut self, service: &Training, revision: u64) -> Api<Value> {
        if !self.run.state.status.terminal() {
            return Err(conflict("attempt_active"));
        }
        let result = service.history()?.remove(&self.attempt, revision)?;
        self.deleted = true;
        self.history_error = None;
        Ok(result)
    }
}
