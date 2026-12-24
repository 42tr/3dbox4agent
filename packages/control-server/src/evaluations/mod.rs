//! Operator-published survey evaluations. The existing command ledger owns
//! writes. No private definitions are put into the public suite catalogue.
use super::*;
mod access;
mod calibration;
mod definition;
mod engine;
mod publication;
mod reports;
mod verification;
pub(super) use access::access;

pub(super) use definition::PROTOCOL;
use definition::*;
use engine::*;
pub(super) use engine::{action_receipt, assignment_receipt, now_ms, Receipt};
pub(super) use publication::{load_release, manifest, recover_calibrations, router};
pub(super) use reports::{board, public_trial, shuffle_trials, trace};

/// World records its own engine fingerprint. Independently pin the Control
/// code which prepares the exam, accepts requests and interprets evidence.
/// Report layout and other Console-only changes do not affect this value.
fn evaluator_digest() -> &'static str {
    static DIGEST: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        hash(concat!(
            include_str!("../evaluation_plan.rs"),
            include_str!("../task_runs.rs"),
            include_str!("mod.rs"),
            include_str!("calibration.rs"),
            include_str!("definition.rs"),
            include_str!("engine.rs"),
            include_str!("verification.rs")
        ))
    });
    DIGEST.as_str()
}

pub(super) fn compatible(run: &Value) -> bool {
    !custom(run) || run["assessment"]["evaluator_sha256"] == evaluator_digest()
}

pub(super) fn custom(run: &Value) -> bool {
    run["assessment"].is_object()
}
pub(super) fn private_suite(suite: &Value) -> bool {
    suite["protocol"] == PROTOCOL
}
pub(super) fn case_fields(t: &Value) -> Value {
    pick(t, &["case_id", "seed", "reverse"])
}
fn stored_draft(run: &Value) -> Result<Draft> {
    serde_json::from_value(run["assessment"]["draft"].clone()).context("evaluation_state_invalid")
}
fn progress(run: &Value) -> Result<Progress> {
    serde_json::from_value(run["assessment"]["progress"].clone())
        .context("evaluation_state_invalid")
}

pub(super) fn attach(r: &mut Value, release: &Value, case: &Value) -> Result<()> {
    ensure!(
        release["evaluator_sha256"] == evaluator_digest(),
        "evaluation_version_unavailable"
    );
    let draft = Draft::parse(&release["draft"])?;
    let d = release["derived"].clone();
    let allowed = draft
        .cases()
        .into_iter()
        .find(|entry| entry == case)
        .context("evaluation_case_invalid")?;
    r["assessment"] = json!({"draft":draft,"case":allowed,"derived":d,"release_id":release["id"],
        "evaluator_sha256":release["evaluator_sha256"],"verifier":release["verifier"],
        "progress":Progress::default(),"runtime_digest":release["runtime_digest"]});
    r["scene"] = release["world"].clone();
    Ok(())
}

pub(super) fn public_summary(r: &Value) -> Value {
    let mut v = pick(
        r,
        &[
            "run_id",
            "status",
            "phase",
            "objective",
            "executor_kind",
            "tick",
            "world_revision",
            "control_epoch",
            "deadline",
            "pending_command",
        ],
    );
    v["evaluation"] = pick(
        &r["evaluation"],
        &["trial_id", "batch_id", "candidate_id", "attempt"],
    );
    v["config"] = pick(
        &r["config"],
        &[
            "max_ticks",
            "max_wall_seconds",
            "dispatch_mode",
            "execution_mode",
            "physics_mode",
        ],
    );
    v["protocol"] = json!(PROTOCOL);
    v["next_actions"] = if r["status"] != "running" {
        json!([])
    } else if r["phase"] == "paused" {
        json!(["box_resume_run"])
    } else {
        json!([
            "box_observe",
            "box_assign_task",
            "box_submit_action",
            "box_advance"
        ])
    };
    v
}

pub(super) fn authorized_device(p: &Principal, r: &Value, id: &str) -> bool {
    !p.operator
        && r["owner_id"] == p.id
        && p.scopes["coordinator"] == true
        && r["evaluation"]["candidate_id"].is_string()
        && r["evaluation"]["trial_id"].is_string()
        && rows(&r["assessment"]["draft"]["device_ids"])
            .iter()
            .any(|v| v == id)
}

pub(super) fn deadline_reason(run: &Value) -> Option<&'static str> {
    let a = &run["assessment"];
    let choice = &a["progress"]["choice"];
    let now = now_ms();
    if choice["selected"].is_null() && choice["deadline_ms"].as_u64().is_some_and(|dt| now >= dt) {
        Some("decision_timeout")
    } else if a["deadline_ms"].as_u64().is_some_and(|dt| now >= dt) {
        Some("wall_budget_exhausted")
    } else {
        None
    }
}

pub(super) fn check_command(
    p: &Principal,
    r: &Value,
    name: &str,
    input: &Value,
    cmd: &Value,
) -> Result<()> {
    ensure!(!p.operator && p.id == r["owner_id"], "forbidden");
    let state = progress(r)?;
    let request = if name == "box_submit_action" {
        &input["action"]["requestId"]
    } else {
        &input["request_id"]
    };
    let pending = r["phase"] == "reconciling"
        && r["pending_command"]["tool"] == name
        && r["pending_command"]["request_id"] == *request;
    if !pending {
        ensure!(deadline_reason(r).is_none(), "budget_exhausted");
    }
    if matches!(name, "box_resume_run" | "box_advance") {
        return Ok(());
    }
    ensure!(
        matches!(name, "box_assign_task" | "box_submit_action"),
        "evaluation_tool_not_allowed"
    );
    let device = field(input, "agent_id")?;
    ensure!(authorized_device(p, r, device), "forbidden");
    if pending && cmd["signature"].is_string() {
        return Ok(());
    }
    if name == "box_assign_task" {
        ensure!(
            r["world_revision"] == input["expected_revision"],
            "revision_conflict"
        );
        ensure!(
            state.choice.as_ref().is_none_or(|c| c.selected.is_none()),
            "evaluation_choice_locked"
        );
        ensure!(
            state.offered(field(input, "task_id")?, device),
            "evaluation_task_not_offered"
        );
    } else {
        let a = &input["action"];
        ensure!(
            a["type"] == "execute_task"
                && a.as_object().is_some_and(|m| m.keys().all(|key| [
                    "requestId",
                    "type",
                    "taskId",
                    "targetTick",
                    "expiresTick"
                ]
                .contains(&key.as_str()))),
            "evaluation_action_not_allowed"
        );
        ensure!(
            state.assigned(field(a, "taskId")?, device),
            "evaluation_assignment_required"
        );
    }
    Ok(())
}

pub(super) fn observe(s: &RunService, r: &Value, input: &Value) -> Result<Value> {
    ensure!(
        input["view"] == "coordinator"
            && input["include_device"] != true
            && !input["agent_id"].is_string(),
        "forbidden"
    );
    ensure!(r["status"] == "running", "run_not_writable");
    ensure!(r["phase"] != "reconciling", "run_reconciling");
    let p = progress(r)?;
    let at = now_ms();
    s.store.edit(
        field(r, "run_id")?,
        |run| {
            run["assessment"]["progress"]["notice"] = json!(false);
            run["assessment"]["progress"]["observed_at_ms"] = json!(at);
            Ok(())
        },
        "",
        Value::Null,
    )?;
    Ok(
        json!({"run_id":r["run_id"],"world_revision":r["world_revision"],"control_epoch":r["control_epoch"],"observation":p.observation(at)}),
    )
}

pub(super) fn blocker(s: &RunService, id: &str) -> Result<Option<&'static str>> {
    let r = s.store.run(id)?;
    let reason = progress(&r)?.stop_reason(&stored_draft(&r)?);
    if reason == Some("work_available") {
        s.store.edit(
            id,
            |run| {
                run["assessment"]["progress"]["notice"] = json!(false);
                Ok(())
            },
            "",
            Value::Null,
        )?;
    }
    Ok(reason)
}

pub(super) fn finish(r: &mut Value, outcome: &str, reason: &str) -> Result<()> {
    if !compatible(r) {
        // Never run the new adjudicator on a partially completed older exam.
        // Keep the original evidence even if its structure has changed.
        r["assessment"]["stopped_at_ms"] = json!(now_ms());
        r["result"] = json!({"version":r["assessment"]["verifier"],"verdict":"invalid_platform",
            "success":false,"reason":"evaluation_version_unavailable","stop_reason":reason,
            "conditions":r["conditions"],"tick":r["tick"],"world_revision":r["world_revision"],
            "response_ms":null});
        return Ok(());
    }
    if custom(r) {
        verification::finish(r, outcome, reason)?;
    }
    Ok(())
}

pub(super) async fn sync(
    s: &RunService,
    r: &Value,
    snapshot: &Value,
    receipt: Option<Receipt<'_>>,
) -> Result<bool> {
    let id = field(r, "run_id")?;
    if r["status"] != "running" {
        return Ok(terminal(r) || r["status"] == "stopping");
    }
    let d = stored_draft(r)?;
    let mut state = progress(r)?;
    if state.revision.is_some() && snapshot["revision"].as_u64() == state.revision {
        return Ok(false);
    }
    let w = &snapshot["world"];
    let raw = if w["done"] == true || w["failed"] == true {
        json!({})
    } else {
        let token = s.credential(id, None).await?;
        s.session_request(r, "GET", "/coordinator/observation", &token, None)
            .await?
    };
    let deadline = r["assessment"]["deadline_ms"]
        .as_u64()
        .context("evaluation_state_invalid")?;
    let failure = state
        .update(
            &d,
            r["assessment"]["case"]["reverse"] == true,
            snapshot,
            &raw,
            receipt,
            deadline,
        )
        .err();
    let events = rows(&w["events"]);
    let previous = r["last_world_event"].as_u64().unwrap_or(0) as usize;
    let stop = if let Some(e) = &failure {
        Some(("failed", e.to_string()))
    } else if snapshot.get("simulationError").is_some()
        || snapshot.get("sessionError").is_some()
        || previous > events.len()
    {
        Some(("failed", "evaluation_frame_gap".into()))
    } else if w["failed"] == true {
        Some(("failed", "world_failed".into()))
    } else if rows(&w["actions"]).iter().any(|a| {
        matches!(
            a["status"].as_str(),
            Some("failed" | "expired" | "cancelled" | "rejected")
        )
    }) {
        Some(("failed", "action_failed".into()))
    } else if state.finished(&d) {
        Some(("completed", "jobs_completed".into()))
    } else if w["done"] == true {
        Some(("failed", "evaluation_unreachable".into()))
    } else if state.tick >= u64::from(d.budget.max_ticks) {
        Some(("timeout", "tick_budget_exhausted".into()))
    } else {
        None
    };
    let checks = verification::checks(&d, &state);
    // Persist the proof, choice lock and latest observation atomically. The
    // enclosing command stays pending until this revision is durable.
    s.store.edit(
        id,
        |run| {
            if run["status"] != "running" {
                return Ok(());
            }
            if failure.is_none() {
                run["assessment"]["progress"] = serde_json::to_value(&state)?;
                run["conditions"] = json!(checks);
            }
            run["world_revision"] = snapshot["revision"].clone();
            run["tick"] = w["tick"].clone();
            run["last_world_event"] = json!(events.len());
            if let Some((status, reason)) = &stop {
                finish(run, status, reason)?;
                run["status"] = json!("stopping");
                run["outcome"] = json!(status);
                run["phase"] = json!("archiving");
                run["control_epoch"] = json!(run["control_epoch"].as_u64().unwrap_or_default() + 1);
                run["reason"] = json!(reason);
            }
            Ok(())
        },
        "world.updated",
        json!({"events":events.iter().skip(previous).collect::<Vec<_>>()}),
    )?;
    Ok(stop.is_some())
}

#[cfg(test)]
mod tests;
