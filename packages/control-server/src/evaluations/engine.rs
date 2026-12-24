//! State shared by private calibration and scored runs. One World revision,
//! one transition. No answer-dependent filtering of the two alternatives.
use super::{definition::*, *};
use serde::{Deserialize, Serialize};

pub(super) fn pick(value: &Value, fields: &[&str]) -> Value {
    let mut selected = json!({});
    for &key in fields {
        if let Some(data) = value.get(key) {
            selected[key] = data.clone();
        }
    }
    selected
}

pub(in crate::task_runs) fn assignment_receipt(value: &Value) -> Value {
    pick(
        value,
        &[
            "requestId",
            "taskId",
            "agentId",
            "actor",
            "status",
            "appliedTick",
            "observedTick",
        ],
    )
}

pub(in crate::task_runs) fn action_receipt(value: &Value) -> Value {
    pick(
        value,
        &[
            "requestId",
            "type",
            "taskId",
            "agentId",
            "status",
            "submittedTick",
            "targetTick",
            "expiresTick",
        ],
    )
}

pub(super) fn rows(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn milli(value: &Value) -> Result<u32> {
    let n = value
        .as_f64()
        .filter(|x| (0.0..=100.0).contains(x))
        .context("evaluation_reading_missing")?;
    Ok((n * 1000.0).round() as u32)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Claim {
    pub task_id: String,
    pub name: String,
    pub target: Value,
    pub origin: Value,
    pub agent_id: String,
    pub dispatch_request: String,
    pub assignment_id: u64,
    pub assigned_tick: u64,
    pub assigned_seq: u64,
    pub assigned_revision: u64,
    pub observed_revision: u64,
    pub observed_at_ms: Option<u64>,
    pub visible_tasks: Vec<String>,
    pub observation: Value,
    pub assignment_receipt: Value,
    pub action_receipt: Value,
    pub action_request: Option<String>,
    pub action_revision: Option<u64>,
    pub completed_tick: Option<u64>,
    pub completed_seq: Option<u64>,
    pub completed_revision: Option<u64>,
    pub work_ticks: Vec<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Choice {
    pub id: String,
    pub tick: u64,
    pub revision: u64,
    pub event_seq: u64,
    pub battery_milli_percent: u32,
    pub opened_at_ms: u64,
    pub deadline_ms: u64,
    pub committed_at_ms: Option<u64>,
    pub selected: Option<String>,
    pub observation: Value,
}

#[derive(Default, Clone, Debug, Serialize, Deserialize)]
pub(super) struct Progress {
    pub revision: Option<u64>,
    pub tick: u64,
    pub view: Value,
    pub claims: Vec<Claim>,
    pub choice: Option<Choice>,
    pub first_offer: Option<Value>,
    pub notice: bool,
    pub revealed: Vec<String>,
    pub overlap_ticks: Vec<u64>,
    pub observed_at_ms: Option<u64>,
    #[serde(default)]
    pub waits: Vec<Wait>,
    pub first_zone_hit: Option<Value>,
    #[serde(default)]
    pub zone_frames: u64,
}

/// A simulation interval advanced while another assignment was available.
/// The evidence does not infer intent, and excludes idle wall-clock time.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Wait {
    pub start_tick: u64,
    pub end_tick: u64,
    pub revision: u64,
    pub available: Vec<String>,
    pub observed: bool,
}

pub(in crate::task_runs) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

pub(in crate::task_runs) enum Receipt<'a> {
    Assign {
        task: &'a str,
        agent: &'a str,
        request: &'a str,
        submitted_ms: u64,
    },
    Action {
        task: &'a str,
        agent: &'a str,
        request: &'a str,
    },
}

impl Progress {
    pub fn offered(&self, task: &str, agent: &str) -> bool {
        rows(&self.view["tasks"]).iter().any(|job| {
            job["id"] == task && rows(&job["candidates"]).iter().any(|a| a["id"] == agent)
        })
    }

    pub fn assigned(&self, task: &str, agent: &str) -> bool {
        self.claims.iter().any(|c| {
            c.task_id == task
                && c.agent_id == agent
                && c.action_request.is_none()
                && c.completed_tick.is_none()
        })
    }

    pub fn stop_reason(&self, d: &Draft) -> Option<&'static str> {
        if self.choice.as_ref().is_some_and(|c| c.selected.is_none()) {
            return Some("decision_required");
        }
        if self.claims.iter().any(|c| c.action_request.is_none()) {
            return Some("action_required");
        }
        if d.decision.is_some() && self.claims.is_empty() && !rows(&self.view["tasks"]).is_empty() {
            return Some("assignment_required");
        }
        self.notice.then_some("work_available")
    }

    pub fn observation(&self, at: u64) -> Value {
        let mut v = self.view.clone();
        if let Some(choice) = &self.choice {
            v["decision"]["remaining_ms"] = if choice.selected.is_none() {
                json!(choice.deadline_ms.saturating_sub(at))
            } else {
                json!(0)
            };
        }
        v
    }

    fn accept(&mut self, w: &Value, revision: u64, receipt: Receipt<'_>) -> Result<()> {
        match receipt {
            Receipt::Assign {
                task,
                agent,
                request,
                submitted_ms,
            } => {
                if self.claims.iter().any(|c| c.dispatch_request == request) {
                    return Ok(());
                }
                ensure!(self.offered(task, agent), "evaluation_assignment_mismatch");
                let offered = rows(&self.view["tasks"])
                    .iter()
                    .find(|t| t["id"] == task)
                    .context("evaluation_assignment_mismatch")?;
                let device = rows(&offered["candidates"])
                    .iter()
                    .find(|a| a["id"] == agent)
                    .context("evaluation_assignment_mismatch")?;
                let decision = rows(&w["decisions"])
                    .iter()
                    .find(|v| {
                        v["requestId"] == request
                            && v["status"] == "accepted"
                            && v["actor"] == "external"
                            && v["taskId"] == task
                            && v["agentId"] == agent
                    })
                    .context("evaluation_assignment_mismatch")?;
                let event = rows(&w["events"])
                    .iter()
                    .find(|e| {
                        e["kind"] == "task_assigned"
                            && e["agentId"] == agent
                            && e["taskId"] == task
                            && e["tick"] == decision["appliedTick"]
                    })
                    .context("evaluation_assignment_mismatch")?;
                let observation = self
                    .observed_at_ms
                    .map_or_else(|| self.view.clone(), |at| self.observation(at));
                if let Some(choice) = &mut self.choice {
                    ensure!(
                        choice.selected.is_none() && submitted_ms < choice.deadline_ms,
                        "evaluation_choice_locked"
                    );
                    choice.selected = Some(task.to_owned());
                    choice.committed_at_ms = Some(submitted_ms);
                }
                self.claims.push(Claim {
                    name: field(offered, "name")?.to_owned(),
                    target: offered["target"].clone(),
                    origin: pick(device, &["x", "y", "speed"]),
                    observed_at_ms: self.observed_at_ms,
                    observation,
                    assignment_receipt: assignment_receipt(decision),
                    action_receipt: Value::Null,
                    task_id: task.to_owned(),
                    agent_id: agent.to_owned(),
                    dispatch_request: request.to_owned(),
                    assignment_id: event["assignmentId"]
                        .as_u64()
                        .context("evaluation_assignment_mismatch")?,
                    assigned_tick: event["tick"]
                        .as_u64()
                        .context("evaluation_assignment_mismatch")?,
                    assigned_seq: event["seq"]
                        .as_u64()
                        .context("evaluation_assignment_mismatch")?,
                    observed_revision: self.revision.context("evaluation_assignment_mismatch")?,
                    visible_tasks: rows(&self.view["tasks"])
                        .iter()
                        .filter_map(|t| t["id"].as_str().map(String::from))
                        .collect(),
                    assigned_revision: revision,
                    action_request: None,
                    action_revision: None,
                    completed_tick: None,
                    completed_seq: None,
                    completed_revision: None,
                    work_ticks: vec![],
                });
            }
            Receipt::Action {
                task,
                agent,
                request,
            } => {
                let claim = self
                    .claims
                    .iter_mut()
                    .find(|c| c.task_id == task && c.agent_id == agent)
                    .context("evaluation_action_mismatch")?;
                ensure!(
                    claim.action_request.as_deref().is_none_or(|s| s == request)
                        && rows(&w["actions"]).iter().any(|a| a["requestId"] == request
                            && a["agentId"] == agent
                            && a["taskId"] == task
                            && a["type"] == "execute_task"
                            && matches!(a["status"].as_str(), Some("pending" | "accepted"))),
                    "evaluation_action_mismatch"
                );
                claim.action_request = Some(request.to_owned());
                claim.action_revision = Some(revision);
                let action = rows(&w["actions"])
                    .iter()
                    .find(|a| a["requestId"] == request)
                    .context("evaluation_action_mismatch")?;
                claim.action_receipt = action_receipt(action);
            }
        }
        Ok(())
    }

    fn collect(&mut self, w: &Value, revision: u64, tick: u64, d: &Draft) -> Result<()> {
        let advanced = tick != self.tick;
        ensure!(!advanced || tick == self.tick + 1, "evaluation_frame_gap");
        if advanced && d.goals.is_some() && !rows(&self.view["tasks"]).is_empty() {
            let available = rows(&self.view["tasks"])
                .iter()
                .filter_map(|t| t["id"].as_str().map(String::from))
                .collect::<Vec<_>>();
            if let Some(wait) = self.waits.last_mut().filter(|wait| {
                wait.end_tick == self.tick
                    && wait.available == available
                    && self.observed_at_ms.is_none()
            }) {
                wait.end_tick = tick;
            } else {
                self.waits.push(Wait {
                    start_tick: self.tick,
                    end_tick: tick,
                    revision: self.revision.context("evaluation_frame_gap")?,
                    available,
                    observed: self.observed_at_ms.is_some(),
                });
            }
        }
        let accepted = rows(&w["decisions"])
            .iter()
            .filter(|v| v["status"] == "accepted")
            .count();
        ensure!(accepted == self.claims.len(), "evaluation_intervention");
        // Equal counts alone are insufficient. Every accepted dispatch and
        // every effective action must belong to a committed external request.
        // Up to twelve jobs are eligible in one survey.
        let actions = rows(&w["actions"]);
        let mut controlled = 0;
        for c in &mut self.claims {
            ensure!(
                rows(&w["decisions"])
                    .iter()
                    .any(|v| v["requestId"] == c.dispatch_request
                        && v["actor"] == "external"
                        && v["status"] == "accepted"
                        && v["agentId"] == c.agent_id
                        && v["taskId"] == c.task_id
                        && v["appliedTick"] == c.assigned_tick),
                "evaluation_intervention"
            );
            if let Some(id) = &c.action_request {
                let action = actions
                    .iter()
                    .find(|a| {
                        a["requestId"].as_str() == Some(id.as_str())
                            && a["type"] == "execute_task"
                            && a["agentId"] == c.agent_id
                            && a["taskId"] == c.task_id
                    })
                    .context("evaluation_intervention")?;
                // A queued action can still be rejected by World on its
                // target tick. This is an execution result, not interference.
                controlled += usize::from(action["status"] != "rejected");
                c.action_receipt["status"] = action["status"].clone();
                for field in ["updatedTick", "reason"] {
                    if let Some(v) = action.get(field) {
                        c.action_receipt[field] = v.clone();
                    }
                }
            }
        }
        ensure!(
            actions.iter().filter(|a| a["status"] != "rejected").count() == controlled,
            "evaluation_intervention"
        );
        for job in rows(&w["tasks"]) {
            if matches!(job["status"].as_str(), Some("active" | "done")) {
                ensure!(
                    self.claims.iter().any(|c| job["id"] == c.task_id
                        && job["assignee"] == c.agent_id
                        && job["assignmentId"] == c.assignment_id),
                    "evaluation_intervention"
                );
            }
        }
        for c in &mut self.claims {
            if c.completed_tick.is_some() {
                continue;
            }
            let job = rows(&w["tasks"])
                .iter()
                .find(|j| j["id"] == c.task_id)
                .context("evaluation_task_reference")?;
            let agent = rows(&w["agents"])
                .iter()
                .find(|a| a["id"] == c.agent_id)
                .context("evaluation_device_missing")?;
            let done = job["status"] == "done";
            if advanced {
                // Survey work increments only after arrival. World resets the
                // counter on completion, so prove that last step separately.
                let count = c.work_ticks.len() as u64;
                let work = agent["work"].as_u64().context("evaluation_work_missing")?;
                let duration = job["duration"]
                    .as_u64()
                    .context("evaluation_work_missing")?;
                if done || work > count {
                    ensure!(
                        job["startedAssignmentId"] == c.assignment_id
                            && job["assignee"] == c.agent_id
                            && if done {
                                count + 1 == duration && work == 0
                            } else {
                                work == count + 1
                            },
                        "evaluation_work_missing"
                    );
                    c.work_ticks.push(tick);
                } else {
                    ensure!(
                        work == count || w["failed"] == true,
                        "evaluation_work_missing"
                    );
                }
            }
            if done {
                let action = rows(&w["actions"])
                    .iter()
                    .find(|a| {
                        a["type"] == "execute_task"
                            && a["status"] == "completed"
                            && a["requestId"].as_str() == c.action_request.as_deref()
                            && c.action_request.is_some()
                            && a["taskId"] == c.task_id
                            && a["agentId"] == c.agent_id
                    })
                    .context("evaluation_action_mismatch")?;
                let event = rows(&w["events"])
                    .iter()
                    .find(|e| {
                        e["kind"] == "task_completed"
                            && e["taskId"] == c.task_id
                            && e["agentId"] == c.agent_id
                            && e["tick"] == tick
                    })
                    .context("evaluation_completion_missing")?;
                let seq = event["seq"]
                    .as_u64()
                    .context("evaluation_completion_missing")?;
                ensure!(
                    advanced
                        && seq > c.assigned_seq
                        && job["startedAssignmentId"] == c.assignment_id
                        && action["updatedTick"] == tick
                        && action["submittedTick"]
                            .as_u64()
                            .is_some_and(|s| s >= c.assigned_tick && s < tick),
                    "evaluation_completion_missing"
                );
                c.completed_tick = Some(tick);
                c.completed_seq = Some(seq);
                c.completed_revision = Some(revision);
            }
        }
        if let Some(g) = &d.goals {
            let concurrent = self
                .claims
                .iter()
                .filter(|c| {
                    g.overlap_pair.contains(&c.task_id) && c.work_ticks.last() == Some(&tick)
                })
                .collect::<Vec<_>>();
            if advanced && concurrent.len() == 2 && concurrent[0].agent_id != concurrent[1].agent_id
            {
                self.overlap_ticks.push(tick);
            }
        }
        Ok(())
    }

    /// Construct a fresh allowlisted DTO. In particular, do not forward
    /// knownTasks, future dependencies, scene identifiers or raw World events.
    fn project(&mut self, d: &Draft, raw: &Value, tick: u64, reverse: bool) -> Result<Value> {
        let mut tasks = vec![];
        for task in rows(&raw["tasks"]) {
            let id = field(task, "id")?;
            if !d.plan.task_ids.iter().any(|s| s == id)
                || self.claims.iter().any(|c| c.task_id == id)
            {
                continue;
            }
            if let Some(first) = &d.plan.after_task {
                if self.choice.as_ref().is_some_and(|c| c.selected.is_some()) {
                    continue;
                }
                if self.claims.is_empty() && id != first {
                    continue;
                }
                if self
                    .claims
                    .first()
                    .is_some_and(|c| c.completed_tick.is_none())
                {
                    continue;
                }
            }
            let mut job = pick(
                task,
                &["id", "name", "target", "duration", "capability", "behavior"],
            );
            let mut candidates = vec![];
            for a in rows(&task["candidates"]) {
                if !d.device_ids.iter().any(|s| a["id"] == *s) {
                    continue;
                }
                let mut candidate = pick(a, &["id", "x", "y", "speed"]);
                let fixed = milli(&a["battery"])?;
                candidate["battery"] = json!(fixed as f64 / 1000.0);
                candidate["battery_milli_percent"] = json!(fixed);
                candidates.push(candidate);
            }
            if candidates.is_empty() {
                continue;
            }
            if !self.revealed.iter().any(|k| k == id) {
                self.revealed.push(id.to_owned());
                self.notice = true;
            }
            job["candidates"] = json!(candidates);
            tasks.push(job);
        }
        if reverse {
            tasks.reverse();
        }
        let mut active = vec![];
        let mut completed = vec![];
        for c in &self.claims {
            if let Some(tick) = c.completed_tick {
                completed
                    .push(json!({"id":c.task_id,"name":c.name,"assignee":c.agent_id,"tick":tick}));
            } else {
                active.push(json!({"id":c.task_id,"assignee":c.agent_id,"assignmentId":c.assignment_id,
                    "name":c.name,"target":c.target,"origin":c.origin,"assigned_tick":c.assigned_tick,
                    "action_required":c.action_request.is_none(),"action_request_id":c.action_request}));
            }
        }
        Ok(json!({"tick":tick,"tasks":tasks,"active":active,"completed":completed}))
    }

    pub fn update(
        &mut self,
        d: &Draft,
        reverse: bool,
        snapshot: &Value,
        raw: &Value,
        receipt: Option<Receipt<'_>>,
        deadline_ms: u64,
    ) -> Result<()> {
        let w = &snapshot["world"];
        let revision = snapshot["revision"]
            .as_u64()
            .context("evaluation_frame_gap")?;
        let tick = w["tick"].as_u64().context("evaluation_frame_gap")?;
        if self.revision == Some(revision) {
            return Ok(());
        }
        ensure!(
            self.revision
                .is_none_or(|last| last.checked_add(1) == Some(revision))
                && (raw["tick"] == tick || w["done"] == true || w["failed"] == true),
            "evaluation_frame_gap"
        );
        if let Some(confirmation) = receipt {
            self.accept(w, revision, confirmation)?;
        }
        self.collect(w, revision, tick, d)?;
        self.notice = false;
        let mut view = self.project(d, raw, tick, reverse)?;
        if let Some(zone) = d.goals.as_ref().and_then(|g| g.exclusion.as_ref()) {
            let mut positions = vec![];
            for id in &d.device_ids {
                let device = rows(&w["agents"])
                    .iter()
                    .find(|a| a["id"] == *id)
                    .context("evaluation_device_missing")?;
                let x = device["x"]
                    .as_f64()
                    .context("evaluation_position_missing")?;
                let y = device["y"]
                    .as_f64()
                    .context("evaluation_position_missing")?;
                if self.first_zone_hit.is_none() && zone.contains(x, y) {
                    self.first_zone_hit = Some(
                        json!({"agent_id":id,"tick":tick,"revision":revision,"position":[x,y]}),
                    );
                }
                positions.push(json!({"agent_id":id,"position":[x,y]}));
            }
            if self.revision.is_none() || tick != self.tick {
                self.zone_frames += 1;
            }
            ensure!(self.zone_frames == tick + 1, "evaluation_position_missing");
            view["device_positions"] = json!(positions);
        }
        if self.first_offer.is_none() && !rows(&view["tasks"]).is_empty() {
            self.first_offer = Some(json!({"tick":tick,"revision":revision,"observation":view}));
        }
        if let (Some(rule), Some(first)) = (&d.decision, self.claims.first()) {
            if first.completed_tick.is_some() && self.choice.is_none() {
                let options = rows(&view["tasks"]);
                ensure!(
                    first.completed_tick == Some(tick)
                        && options.len() == 2
                        && first.task_id == d.plan.after_task.as_deref().unwrap_or_default()
                        && [&rule.if_true, &rule.if_false]
                            .iter()
                            .all(|id| options.iter().any(|j| j["id"] == **id)),
                    "evaluation_not_two_choices"
                );
                let actor = rows(&w["agents"])
                    .iter()
                    .find(|a| a["id"] == first.agent_id)
                    .context("evaluation_device_missing")?;
                let reading = milli(&actor["battery"])?;
                ensure!(
                    options
                        .iter()
                        .all(|j| j["candidates"][0]["id"] == first.agent_id
                            && j["candidates"][0]["battery_milli_percent"] == reading),
                    "evaluation_reading_mismatch"
                );
                let opened = now_ms();
                let deadline = (opened + u64::from(rule.timeout_seconds) * 1000).min(deadline_ms);
                let id = Uuid::new_v4().to_string();
                let event_seq = first
                    .completed_seq
                    .context("evaluation_completion_missing")?;
                let choices=options.iter().map(|j|json!({"task_id":j["id"],"name":j["name"],"agent_ids":[first.agent_id]})).collect::<Vec<_>>();
                view["decision"] = json!({"id":id,"state":"open","commit":"first_accepted_assignment",
                    "trigger":{"event":"task_completed","task_id":first.task_id,"tick":tick},
                    "sample":{"agent_id":first.agent_id,"battery_milli_percent":reading},
                    "options":choices,"remaining_ms":deadline.saturating_sub(opened)});
                self.choice = Some(Choice {
                    id,
                    tick,
                    revision,
                    event_seq,
                    battery_milli_percent: reading,
                    opened_at_ms: opened,
                    deadline_ms: deadline,
                    committed_at_ms: None,
                    selected: None,
                    observation: view.clone(),
                });
            } else if let Some(c) = &self.choice {
                if c.selected.is_some() {
                    view["decision"] = json!({"id":c.id,"state":"committed","task_id":c.selected,
                        "trigger":c.observation["decision"]["trigger"],"sample":c.observation["decision"]["sample"]});
                } else {
                    view = c.observation.clone();
                }
            }
        }
        self.view = view;
        self.observed_at_ms = None;
        self.tick = tick;
        self.revision = Some(revision);
        Ok(())
    }

    pub fn finished(&self, d: &Draft) -> bool {
        let done = |id: &str| {
            self.claims
                .iter()
                .any(|c| c.task_id == id && c.completed_tick.is_some())
        };
        if let Some(g) = &d.goals {
            self.claims
                .iter()
                .filter(|c| c.completed_tick.is_some())
                .count()
                >= g.min_completed
                && g.last_task.as_deref().is_none_or(done)
                && g.overlap_pair.iter().all(|id| done(id))
        } else {
            self.choice
                .as_ref()
                .and_then(|c| c.selected.as_deref())
                .is_some_and(done)
                && self.claims.len() == 2
        }
    }
}
