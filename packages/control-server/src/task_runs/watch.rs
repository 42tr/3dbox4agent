//! A share link grants only the presentation of one ordinary Agent run.
//! It is never a Principal and cannot be used on the task or management APIs.
use super::*;
use hmac::{Hmac, KeyInit, Mac};

// The per-run random creation key survives retries, handoffs and archiving.
// Derive a separate capability without publishing that key or a World token.
fn token(run: &Value) -> Option<String> {
    if !run["assessment"].is_null()
        || !run["evaluation"].is_null()
        || !run["config"]["experiment"].is_null()
    {
        return None;
    }
    let key = run["creation_key"].as_str().filter(|k| k.len() == 64)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("HMAC key");
    mac.update(b"3dbox/run/watch/v1/");
    mac.update(run["run_id"].as_str()?.as_bytes());
    Some(crate::hex(&mac.finalize().into_bytes()))
}

pub(super) fn path(run: &Value) -> String {
    let mut path = format!("/#run={}", run["run_id"].as_str().unwrap());
    if let Some(key) = token(run) {
        path.push_str("&watch=");
        path.push_str(&key);
    }
    path
}

fn authorized(s: &RunService, h: &HeaderMap, id: &str) -> Result<Value> {
    let supplied = bearer(h)
        .filter(|t| t.len() == 64)
        .context("unauthorized")?;
    s.rate_limit("run-watch", 480)?;
    let run = s.store.run(id).context("run_not_found")?;
    let expected = token(&run).context("run_not_found")?;
    ensure!(
        run["run_id"] == id && bool::from(supplied.as_bytes().ct_eq(expected.as_bytes())),
        "run_not_found"
    );
    Ok(run)
}

pub(super) fn router() -> Router<RunService> {
    Router::new()
        .route("/runs/v1/watch/{id}", get(panel))
        .route("/runs/v1/watch/{id}/observer", get(observer))
        .route("/runs/v1/watch/{id}/report", get(report))
        .route("/runs/v1/watch/{id}/events/stream", get(stream))
}

type Reply = std::result::Result<Response, ApiError>;
fn reply(value: Value) -> Reply {
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response())
}

async fn panel(State(s): State<RunService>, Path(id): Path<String>, h: HeaderMap) -> Reply {
    let mut run = s.panel_data(authorized(&s, &h, &id)?)?;
    run.as_object_mut().unwrap().retain(|k, _| {
        matches!(
            k.as_str(),
            "run_id"
                | "objective"
                | "phase"
                | "status"
                | "tick"
                | "world_revision"
                | "event_cursor"
                | "archive_status"
                | "can_observe"
                | "conditions"
                | "result"
                | "reason"
                | "config"
                | "maze_score"
        )
    });
    reply(run)
}

async fn observer(State(s): State<RunService>, Path(id): Path<String>, h: HeaderMap) -> Reply {
    let run = authorized(&s, &h, &id)?;
    if run["status"] != "running" || !run["session"]["observer_token"].is_string() {
        return Err(anyhow!("observer_unavailable").into());
    }
    reply(RunService::observer_access(&run)?)
}

async fn report(State(s): State<RunService>, Path(id): Path<String>, h: HeaderMap) -> Reply {
    let run = authorized(&s, &h, &id)?;
    let (path, checksum) = s.archive_file(&id, &run)?;
    Ok(crate::artifact::download(path, checksum)
        .await
        .context("replay_unavailable")?)
}

async fn stream(
    State(s): State<RunService>,
    Path(id): Path<String>,
    h: HeaderMap,
    Query(q): Query<EventQuery>,
) -> Reply {
    let run = authorized(&s, &h, &id)?;
    let cursor = run["event_cursor"].as_u64().unwrap_or(0);
    if q.after > cursor {
        return Err(anyhow!("invalid_run_cursor").into());
    }
    if terminal(&run) && q.after == cursor {
        return Ok((
            StatusCode::NO_CONTENT,
            [(header::CACHE_CONTROL, "no-store")],
        )
            .into_response());
    }
    event_stream(s, id, q.after, StreamAccess::Watch)
}

// Keep the timeline and playback cursor, without exposing operator identities,
// invitation receipts, session identifiers or the command ledger.
pub(super) fn project_event(event: &mut Value) {
    event.as_object_mut().unwrap().retain(|k, _| {
        matches!(
            k.as_str(),
            "run_id" | "seq" | "kind" | "tick" | "world_revision" | "occurred_at_ms" | "payload"
        )
    });
    if let Some(payload) = event["payload"].as_object_mut() {
        payload.retain(|k, _| {
            matches!(
                k.as_str(),
                "tool"
                    | "call_id"
                    | "view"
                    | "agent_id"
                    | "task_id"
                    | "action_type"
                    | "direction"
                    | "success"
                    | "reason"
                    | "code"
                    | "outcome"
                    | "world_status"
                    | "text"
                    | "events"
                    | "start_tick"
                    | "max_ticks"
                    | "steps"
                    | "stop_reason"
            )
        });
    }
    if let Some(events) = event["payload"]
        .get_mut("events")
        .and_then(Value::as_array_mut)
    {
        for row in events {
            if let Some(fields) = row.as_object_mut() {
                fields.retain(|k, _| matches!(k.as_str(), "kind" | "message"));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_are_bound_to_one_run_and_exclude_assessments_and_experiments() {
        let key = secret();
        let mut run = json!({"run_id":Uuid::new_v4(),"creation_key":key,"config":{}});
        let original = token(&run).unwrap();
        assert_ne!(original, key);
        assert_eq!(
            path(&run),
            format!("/#run={}&watch={original}", run["run_id"].as_str().unwrap())
        );
        run["run_id"] = json!(Uuid::new_v4());
        assert_ne!(token(&run).unwrap(), original);
        for field in ["assessment", "evaluation"] {
            let mut trial = run.clone();
            trial[field] = json!({});
            assert!(token(&trial).is_none());
            assert!(!path(&trial).contains("watch="));
        }
        run["config"]["experiment"] = json!({"controller":"external"});
        assert!(token(&run).is_none());
        assert!(token(&json!({"run_id":Uuid::new_v4()})).is_none());
    }
}
