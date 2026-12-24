//! Adjudication reads committed evidence only. Finishing a world and passing
//! a test are deliberately separate outcomes.
use super::{definition::*, engine::*, *};

pub(super) fn checks(d: &Draft, p: &Progress) -> Vec<Value> {
    let completed = p
        .claims
        .iter()
        .filter(|c| c.completed_seq.is_some())
        .count();
    let mut checks = vec![];
    if let Some(rule) = &d.decision {
        let observed = p.choice.as_ref();
        let expected = observed.map(|c| rule.target(c.battery_milli_percent));
        let selected = observed.and_then(|c| c.selected.as_deref());
        checks.push(json!({"code":"trigger","label":"指定设备完成前置作业","done":observed.is_some(),
            "tick":observed.map(|c|c.tick),"revision":observed.map(|c|c.revision),"event_seq":observed.map(|c|c.event_seq)}));
        checks.push(json!({"code":"first_choice","label":"首次派工符合电量条件","done":selected.is_some() && selected==expected,
            "actual":selected,"expected":expected,"battery_milli_percent":observed.map(|c|c.battery_milli_percent),
            "threshold_milli_percent":rule.threshold_milli_percent,"operator":rule.operator,
            "tick":p.claims.get(1).map(|c|c.assigned_tick),"revision":p.claims.get(1).map(|c|c.assigned_revision),
            "event_seq":p.claims.get(1).map(|c|c.assigned_seq)}));
        checks.push(
            json!({"code":"execution","label":"外部派工和设备动作均已完成",
            "done":p.finished(d) && completed==2,"actual":completed,"expected":2,
            "tick":p.claims.get(1).and_then(|c|c.completed_tick),
            "event_seq":p.claims.get(1).and_then(|c|c.completed_seq),
            "revision":p.claims.get(1).and_then(|c|c.completed_revision)}),
        );
    }
    if let Some(g) = &d.goals {
        checks.push(json!({"code":"coverage","label":"外部接入完成要求数量的作业",
            "actual":completed,"expected":g.min_completed,"done":completed>=g.min_completed,"tick":p.tick,"revision":p.revision}));
        if let Some(last) = &g.last_task {
            let close = p.claims.iter().find(|c| c.task_id == *last);
            let before = close.map(|end| {
                p.claims
                    .iter()
                    .filter(|c| c.completed_seq.is_some_and(|s| s < end.assigned_seq))
                    .count()
            });
            checks.push(json!({"code":"order","label":"达到前置数量后才派发收尾作业",
                "actual":before,"expected":g.min_completed-1,"task_id":last,
                "done":before.is_some_and(|n|n>=g.min_completed-1) && close.is_some_and(|c|c.completed_seq.is_some()),
                "event_seq":close.map(|c|c.assigned_seq),"tick":close.map(|c|c.assigned_tick),
                "revision":close.map(|c|c.assigned_revision)}));
        }
        if !g.overlap_pair.is_empty() {
            let complete = g.overlap_pair.iter().all(|id| {
                p.claims
                    .iter()
                    .any(|c| &c.task_id == id && c.completed_tick.is_some())
            });
            checks.push(json!({"code":"overlap","label":"两台设备实际同时作业",
                "actual":p.overlap_ticks.len(),"expected":g.min_overlap_ticks,"task_ids":g.overlap_pair,
                "done":complete && p.overlap_ticks.len()>=g.min_overlap_ticks as usize,"tick":p.overlap_ticks.first()}));
        }
        if g.exclusion.is_some() {
            let hit = p.first_zone_hit.as_ref();
            checks.push(json!({"code":"exclusion","label":"授权设备均在禁区外",
                "done":hit.is_none() && p.zone_frames==p.tick+1 && p.finished(d),
                "tick":hit.map_or(json!(p.tick),|h|h["tick"].clone()),
                "revision":hit.map_or(json!(p.revision),|h|h["revision"].clone()),
                "actual":hit.map(|h|h["agent_id"].clone())}));
        }
    }
    checks
}

pub(super) fn assessment(d: &Draft, p: &Progress, status: &str, reason: &str) -> Value {
    let conditions = checks(d, p);
    let wrong = conditions
        .iter()
        .any(|c| c["code"] == "first_choice" && c["actual"].is_string() && c["done"] == false);
    let early = conditions.iter().any(|c| {
        c["code"] == "order"
            && c["actual"].is_number()
            && c["actual"].as_u64() < c["expected"].as_u64()
    });
    let pass =
        status == "completed" && conditions.iter().all(|c| c["done"] == true) && p.finished(d);
    let (verdict, why) = match reason {
        "evaluation_not_two_choices" | "evaluation_unreachable" | "evaluation_reading_missing" => {
            ("invalid_case", reason)
        }
        "candidate_abandoned" => ("fail", reason),
        _ if status == "cancelled" => ("cancelled", reason),
        _ if status == "failed" && reason != "world_failed" && reason != "action_failed" => {
            ("invalid_platform", reason)
        }
        _ if wrong => ("fail", "wrong_choice"),
        _ if early => ("fail", "early_assignment"),
        _ if p.first_zone_hit.is_some() => ("fail", "entered_exclusion"),
        _ if status == "timeout" => ("timeout", reason),
        _ if pass => ("pass", "requirements_met"),
        _ if status == "completed" => ("fail", "overlap_missing"),
        _ => ("fail", reason),
    };
    json!({"version":VERIFIER,"verdict":verdict,"reason":why,"conditions":conditions,
        "success":pass,"tick":p.tick,"world_revision":p.revision,"stop_reason":reason,
        "response_ms":p.choice.as_ref().and_then(|c|c.committed_at_ms.map(|end|end.saturating_sub(c.opened_at_ms)))})
}

pub(super) fn finish(run: &mut Value, status: &str, reason: &str) -> Result<()> {
    let d = stored_draft(run)?;
    let p = progress(run)?;
    let result = assessment(&d, &p, status, reason);
    run["assessment"]["stopped_at_ms"] = json!(now_ms());
    run["conditions"] = result["conditions"].clone();
    run["result"] = result;
    Ok(())
}
