use super::*;

// Only the operator board needs these event references. Preserve the timing
// of effective actions without shipping observation snapshots or request IDs
// for every trial in a batch.
pub(in crate::task_runs) fn trace(progress: &Value) -> Value {
    let claims = rows(&progress["claims"])
        .iter()
        .map(|c| {
            let mut item = pick(
                c,
                &[
                    "agent_id",
                    "task_id",
                    "assigned_seq",
                    "assigned_tick",
                    "completed_seq",
                    "completed_tick",
                    "work_ticks",
                ],
            );
            item["action_request"] = json!(c["action_request"].is_string());
            item
        })
        .collect::<Vec<_>>();
    let choice = progress["choice"].is_object().then(|| {
        pick(
            &progress["choice"],
            &["tick", "battery_milli_percent", "event_seq"],
        )
    });
    json!({"claims":claims,"choice":choice})
}

pub(in crate::task_runs) fn public_trial(row: &Value) -> Value {
    if row["protocol"] != PROTOCOL {
        return row.clone();
    }
    let mut out = pick(
        row,
        &[
            "protocol",
            "id",
            "batch_id",
            "candidate_id",
            "attempt",
            "run_id",
            "status",
        ],
    );
    // Lifecycle only. For a legal but incorrect choice, the course of the
    // session is identical to a correct execution of that job.
    if row["verdict"] == "fail" && row["lifecycle"].is_string() {
        out["status"] = row["lifecycle"].clone();
    }
    out
}

pub(in crate::task_runs) fn shuffle_trials(
    release: &Value,
    batch_id: &str,
    candidates: &[Value],
    repetitions: u64,
) -> Vec<Value> {
    let mut trials = vec![];
    for case in rows(&release["cases"]) {
        for repeat in 1..=repetitions {
            for c in candidates {
                trials.push(
                    json!({"id":Uuid::new_v4(),"protocol":PROTOCOL,"batch_id":batch_id,
                    "candidate_id":c["id"],"case_id":case["case_id"],"seed":case["seed"],
                    "reverse":case["reverse"],"repeat":repeat,"attempt":0,"previous_attempts":[]}),
                );
            }
        }
    }
    // Pagination order must not encode a secret case or its reverse.
    trials.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    trials
}

fn valid(t: &Value) -> bool {
    matches!(t["verdict"].as_str(), Some("pass" | "fail" | "timeout"))
}

fn rate(success: usize, total: usize) -> Value {
    if total == 0 {
        Value::Null
    } else {
        json!(success as f64 / total as f64)
    }
}

fn mean(values: &[&Value], key: &str) -> Value {
    let n = values.len();
    if n == 0 {
        return Value::Null;
    }
    values
        .iter()
        .map(|v| v[key].as_f64())
        .sum::<Option<f64>>()
        .map_or(Value::Null, |v| json!(v / n as f64))
}

pub(in crate::task_runs) fn board(
    batch: Value,
    candidates: Vec<Value>,
    mut trials: Vec<Value>,
    blocked: bool,
) -> Value {
    let decision = batch["suite"]["objective"]["mode"] == "decision";
    trials.sort_by_key(|t| {
        (
            t["case_id"].as_str().unwrap_or("").to_owned(),
            t["repeat"].as_u64(),
            t["candidate_id"].as_str().unwrap_or("").to_owned(),
        )
    });
    let entries=candidates.iter().map(|candidate|{
        let own=trials.iter().filter(|r|r["candidate_id"]==candidate["id"]).collect::<Vec<_>>();
        let usable=own.iter().copied().filter(|t|valid(t)).collect::<Vec<_>>();
        let passes=usable.iter().copied().filter(|t|t["verdict"]=="pass").collect::<Vec<_>>();
        let decisions=usable.iter().filter(|t|t["decided"]==true).count();
        let reached=usable.iter().filter(|t|t["decision_reached"]==true).count();
        let correct=usable.iter().filter(|t|t["correct_choice"]==true).count();
        let executed=usable.iter().filter(|t|t["correct_choice"]==true && t["execution_completed"]==true).count();
        let finished=own.iter().filter(|t| t["verdict"].is_string()).count();
        let claimed=own.iter().filter(|t|t["run_id"].is_string()).count();
        let verdicts=|key:&str|own.iter().filter(|t|t["verdict"]==key).count();
        let cancelled=verdicts("cancelled");
        let usage=usable.iter().filter(|t|t["usage"].is_object()).count();
        let total=|key:&str|if usage==0 || usage!=usable.len(){None}else{
            usable.iter().map(|r|r["usage"][key].as_f64()).sum::<Option<f64>>()};
        json!({"candidate":candidate,"expected":own.len(),"claimed":claimed,"finished":finished,"valid":usable.len(),
            "invalid":finished-usable.len()-cancelled,"invalid_platform":verdicts("invalid_platform"),
            "invalid_case":verdicts("invalid_case"),"cancelled":cancelled,"failed":verdicts("fail"),"timeouts":verdicts("timeout"),
            "successful":passes.len(),"success_rate":rate(passes.len(),usable.len()),
            "decision_reached":decision.then_some(reached),"decision_reach_rate":decision.then(||rate(reached,usable.len())),
            "decisions":decision.then_some(decisions),"correct_choices":decision.then_some(correct),"choice_accuracy":rate(correct,decisions),
            "completed_after_correct":decision.then_some(executed),"execution_given_correct":rate(executed,correct),
            "completion_ticks":mean(&passes,"tick"),"tool_calls":mean(&usable,"tool_calls"),"elapsed_seconds":mean(&usable,"elapsed_seconds"),
            "usage_samples":usage,"input_tokens":total("input_tokens"),"output_tokens":total("output_tokens"),"cost_usd":total("cost_usd")})
    }).collect::<Vec<_>>();
    let finished = trials.iter().filter(|t| t["verdict"].is_string()).count();
    let usable = trials.iter().filter(|t| valid(t)).count();
    let status = if blocked {
        "blocked"
    } else if finished != trials.len() {
        "running"
    } else if usable != finished {
        "incomplete"
    } else {
        "completed"
    };
    json!({"batch":batch,"expected":trials.len(),"finished":finished,"valid":usable,"ranked":false,
        "status":status,"blocked":blocked,"entries":entries,"trials":trials,"scoring_policy":{"version":VERIFIER},
        "identity_source":"client_reported","usage_source":"client_reported"})
}

pub(super) async fn evidence(
    State(s): State<RunService>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    let p = principal(&s, &h)?;
    if !p.operator {
        return Err(anyhow!("forbidden").into());
    }
    let r = s.authorized(&p, &id)?;
    if !custom(&r) {
        return Err(anyhow!("evaluation_not_found").into());
    }
    let a = &r["assessment"];
    Ok(Json(
        json!({"run_id":id,"status":r["status"],"attempt":r["evaluation"]["attempt"],
        "identity":{"integration_id":r["owner_id"],"candidate_id":r["evaluation"]["candidate_id"]},
        "trial_id":r["evaluation"]["trial_id"],"source_id":a["draft"]["release_id"],"release_id":a["release_id"],
        "derived":a["derived"],"case":a["case"],"objective":r["objective"],"progress":a["progress"],
        "evaluator_sha256":a["evaluator_sha256"],"runtime_digest":a["runtime_digest"],
        "archive_status":r["archive_status"],"archive_start":r["archive_start"],"result":r["result"]}),
    ))
}
