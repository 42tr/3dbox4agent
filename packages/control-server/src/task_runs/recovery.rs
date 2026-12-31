//! Recover accepted, durable commands. A dropped HTTP future can leave a
//! pending row even if no run.reconciling event was written. The row, not
//! the phase, is the source of truth. Never manufacture a new request ID.
use super::*;

const MAX_RETRIES: u64 = 3;

impl RunService {
    // Only the authenticated owner receives its own arguments, never viewers.
    pub(super) fn describe_pending(&self, run: &Value, view: &mut Value) -> Result<()> {
        if run["phase"] == "paused" {
            return Ok(());
        }
        let id = field(run, "run_id")?;
        if let Some(row) = self.store.pending(id)?.first() {
            let cmd = &row["command"];
            if cmd["actor_id"] == run["owner_id"] && cmd["input"]["run_id"] == id {
                view["recovery"] = json!({
                    "tool":row["tool"], "input":cmd["input"], "retry_after_ms":1000,
                    "attempts":cmd["recovery_attempts"].as_u64().unwrap_or(0)
                });
                view["next_actions"] = json!(["box_get_run"]);
            }
        }
        Ok(())
    }

    // Called with the run lock held. Do not block other runs' deadline checks
    // while waiting on a World whose previous response may already be lost.
    pub(super) fn pending_retry(&self, run: &Value) -> Result<Option<Value>> {
        if run["status"] != "running"
            || run["phase"] == "paused"
            || evaluations::custom(run)
            || run["evaluation"].is_object()
        {
            return Ok(None);
        }
        let Some(row) = self
            .store
            .pending(field(run, "run_id")?)?
            .into_iter()
            .next()
        else {
            return Ok(None);
        };
        let cmd = &row["command"];
        if !matches!(
            row["tool"].as_str(),
            Some("box_advance" | "box_step" | "box_submit_action" | "box_assign_task")
        ) || cmd["actor_id"] != run["owner_id"]
            || cmd["input"]["run_id"] != run["run_id"]
            || cmd["input"]["control_epoch"] != run["control_epoch"]
        {
            return Ok(None);
        }
        let attempts = cmd["recovery_attempts"].as_u64().unwrap_or(0);
        let last = cmd["last_recovery"]
            .as_u64()
            .or_else(|| cmd["started_at"].as_u64())
            .unwrap_or(0);
        Ok((now().saturating_sub(last) >= (3 << attempts.min(2))).then_some(row))
    }

    pub(super) async fn recover_command(&self, run: &Value, row: &Value) -> Result<()> {
        let id = field(run, "run_id")?;
        let tool = field(row, "tool")?;
        let cmd = &row["command"];
        let input = &cmd["input"];
        let attempt = cmd["recovery_attempts"].as_u64().unwrap_or(0);
        let request = if matches!(tool, "box_submit_action" | "box_step") {
            &input["action"]["requestId"]
        } else {
            &input["request_id"]
        };
        if attempt >= MAX_RETRIES
            || row["request_id"] != *request
            || cmd["signature"] != hash(&input.to_string())
        {
            return self.fail(id, "command_confirmation_failed");
        }
        let p = if invitations::is_trial(run) {
            invitations::recovery_identity(self, run)?
        } else {
            let owner = field(run, "owner_id")?;
            let Some((_, scopes)) = self.store.integrations()?.into_iter().find(|(_, i)| {
                i["id"] == owner
                    && i["revoked"] != true
                    && i["expires_at"].as_u64().unwrap_or(0) > now()
            }) else {
                return self.fail(id, "integration_inactive");
            };
            Principal {
                id: owner.into(),
                operator: false,
                scopes,
            }
        };
        let latest = self.store.run(id)?;
        if latest["status"] != "running"
            || latest["phase"] == "paused"
            || latest["control_epoch"] != input["control_epoch"]
            || now() >= latest["deadline"].as_u64().unwrap_or(0)
        {
            return Ok(());
        }
        if latest["phase"] != "reconciling" {
            self.store.edit(
                id,
                |r| {
                    ensure!(
                        r["status"] == "running"
                            && r["phase"] != "paused"
                            && r["control_epoch"] == input["control_epoch"],
                        "run_not_writable"
                    );
                    r["phase"] = json!("reconciling");
                    r["pending_command"] = json!({"tool":tool,"request_id":request});
                    Ok(())
                },
                "run.reconciling",
                json!({"automatic":true}),
            )?;
        }
        let result = self.issue_command(&p, tool, input, true).await;
        tracing::info!(
            run_id = id,
            tool,
            attempt = attempt + 1,
            confirmed = result.is_ok(),
            "agent command recovery"
        );
        if let Err(error) = result {
            let reason = error.to_string();
            if reason == "outcome_unknown" {
                if attempt + 1 >= MAX_RETRIES {
                    self.fail(id, "command_confirmation_failed")?;
                }
            } else if matches!(
                reason.as_str(),
                "step_receipt_not_found" | "revision_conflict" | "world_revision_changed"
            ) {
                self.fail(id, "command_confirmation_failed")?;
            }
        }
        Ok(())
    }
}
