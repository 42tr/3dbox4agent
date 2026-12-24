use super::*;

fn decision() -> Draft {
    Draft::parse(&json!({
        "format":PROTOCOL,"name":"sample","release_id":"a".repeat(64),
        "plan":{"scene_id":"one","task_ids":["begin","continue","return"],"after_task":"begin"},
        "device_ids":["a"],"seeds":[42,1000],"budget":{"max_ticks":100,"wall_seconds":120},
        "decision":{"operator":"gte","threshold_milli_percent":90000,"timeout_seconds":20,
            "if_true":"continue","if_false":"return"}
    }))
    .unwrap()
}

#[test]
fn comparison_boundary_and_validation() {
    let mut d = decision();
    for (op, want) in [
        ("gt", [false, false, true]),
        ("gte", [false, true, true]),
        ("lt", [true, false, false]),
        ("lte", [true, true, false]),
    ] {
        let rule = d.decision.as_mut().unwrap();
        rule.operator = op.to_owned();
        assert_eq!([89999, 90000, 90001].map(|n| rule.matches(n)), want);
    }
    assert_eq!(d.cases().len(), 4);
    for (key, v) in [
        ("seeds", json!([3, 3])),
        ("goals", json!({"min_completed":1})),
        ("extra_code", json!("no")),
        ("device_ids", json!(["a", "b"])),
    ] {
        let mut draft = json!(d);
        draft[key] = v;
        assert!(Draft::parse(&draft).is_err());
    }
    let mut draft = json!(d);
    draft["decision"]["if_false"] = json!("begin");
    assert!(Draft::parse(&draft).is_err());
}

fn offered(id: &str) -> Value {
    json!({"id":id,"name":id,"duration":1,"target":[1,2],"behavior":"survey","capability":"survey",
        "secret":"not-visible","candidates":[{"id":"outsider","battery":50},
            {"id":"a","x":1,"y":2,"speed":1,"battery":90.000_4,"secret":"not-visible"}]})
}

/// The full event list is deliberately out of order. A completion needs a
/// matching action, task, agent, work step, and a later event sequence.
fn assigned() -> (Draft, Progress, Value, Value) {
    let draft = decision();
    let mut p = Progress::default();
    let mut snapshot = json!({"revision":0,"world":{"tick":0,"agents":[{"id":"a","work":0,"battery":90.000_4}],
        "tasks":[],"events":[],"actions":[],"decisions":[]}});
    let raw = json!({"tick":0,"knownTasks":["future"],"tasks":[offered("begin"),offered("continue"),offered("other")]});
    p.update(&draft, false, &snapshot, &raw, None, u64::MAX)
        .unwrap();
    assert_eq!(p.stop_reason(&draft), Some("assignment_required"));
    assert_eq!(rows(&p.view["tasks"]).len(), 1);
    assert_eq!(rows(&p.view["tasks"][0]["candidates"]).len(), 1);
    assert!(!p.view.to_string().contains("not-visible"));
    assert!(!p.view.to_string().contains("future"));
    snapshot["revision"] = json!(1);
    snapshot["world"]["tasks"] =
        json!([{"id":"begin","status":"active","assignmentId":4,"assignee":"a","duration":1}]);
    snapshot["world"]["events"] = json!([{"kind":"task_assigned","taskId":"begin","agentId":"a","assignmentId":4,"tick":0,"seq":2}]);
    snapshot["world"]["decisions"] = json!([{"requestId":"job","actor":"external","taskId":"begin","agentId":"a","appliedTick":0,"status":"accepted"}]);
    let empty = json!({"tick":0,"tasks":[]});
    let dispatch = Receipt::Assign {
        task: "begin",
        agent: "a",
        request: "job",
        submitted_ms: now_ms(),
    };
    p.update(&draft, false, &snapshot, &empty, Some(dispatch), u64::MAX)
        .unwrap();
    assert_eq!(p.stop_reason(&draft), Some("action_required"));
    snapshot["revision"] = json!(2);
    snapshot["world"]["actions"] = json!([{"type":"execute_task","requestId":"go","submittedTick":0,
        "agentId":"a","taskId":"begin","status":"pending"}]);
    p.update(
        &draft,
        false,
        &snapshot,
        &empty,
        Some(Receipt::Action {
            task: "begin",
            agent: "a",
            request: "go",
        }),
        u64::MAX,
    )
    .unwrap();
    assert_eq!(p.stop_reason(&draft), None);
    snapshot["revision"] = json!(3);
    let world = &mut snapshot["world"];
    world["tick"] = json!(1);
    world["tasks"][0]["status"] = json!("done");
    world["tasks"][0]["startedAssignmentId"] = json!(4);
    world["actions"][0]["status"] = json!("completed");
    world["actions"][0]["updatedTick"] = json!(1);
    world["events"].as_array_mut().unwrap().insert(
        0,
        json!({"kind":"task_completed",
        "taskId":"begin","agentId":"a","tick":1,"seq":5}),
    );
    let raw = json!({"tick":1,"tasks":[offered("continue"),offered("return")]});
    (draft, p, snapshot, raw)
}

#[test]
fn only_projection_order_changes_and_choice_is_frozen() {
    let (d, mut p, snap, raw) = assigned();
    let mut other = p.clone();
    p.update(&d, false, &snap, &raw, None, u64::MAX).unwrap();
    other.update(&d, true, &snap, &raw, None, u64::MAX).unwrap();
    assert_eq!(p.view["tasks"][0]["id"], "continue");
    assert_eq!(other.view["tasks"][0]["id"], "return");
    assert_eq!(p.view["decision"]["sample"]["battery_milli_percent"], 90000);
    assert_eq!(
        p.view["decision"]["sample"],
        other.view["decision"]["sample"]
    );
    assert_eq!(p.stop_reason(&d), Some("decision_required"));
    let before = json!(p);
    p.update(&d, true, &snap, &json!({}), None, u64::MAX)
        .unwrap();
    assert_eq!(before, json!(p));
    assert_eq!(p.claims[0].work_ticks, vec![1]);
    assert_eq!(p.claims[0].completed_seq, Some(5));
    assert!(!p.finished(&d));
}

#[test]
fn missing_or_inconsistent_proof_never_becomes_a_business_failure() {
    let (d, p, snap, raw) = assigned();
    for (path, value, expected) in [
        ("/revision", json!(4), "evaluation_frame_gap"),
        (
            "/world/events/0/seq",
            json!(1),
            "evaluation_completion_missing",
        ),
        ("/world/events", json!([]), "evaluation_completion_missing"),
        (
            "/world/actions/0/status",
            json!("pending"),
            "evaluation_action_mismatch",
        ),
        (
            "/world/tasks/0/duration",
            json!(4),
            "evaluation_work_missing",
        ),
        (
            "/world/agents/0/battery",
            json!(89.999),
            "evaluation_reading_mismatch",
        ),
        ("/world/decisions", json!([]), "evaluation_intervention"),
        (
            "/world/decisions/0/actor",
            json!("builtin"),
            "evaluation_intervention",
        ),
        (
            "/world/decisions/0/requestId",
            json!("different"),
            "evaluation_intervention",
        ),
        (
            "/world/actions/0/requestId",
            json!("different"),
            "evaluation_intervention",
        ),
    ] {
        let mut s = snap.clone();
        *s.pointer_mut(path).unwrap() = value;
        let error = p
            .clone()
            .update(&d, false, &s, &raw, None, u64::MAX)
            .unwrap_err();
        assert_eq!(error.to_string(), expected);
        assert_eq!(
            verification::assessment(&d, &p, "failed", expected)["verdict"],
            "invalid_platform"
        );
    }
    let mut intervention = snap.clone();
    intervention["world"]["actions"]
        .as_array_mut()
        .unwrap()
        .push(json!({"status":"completed","type":"move","requestId":"extra","agentId":"a"}));
    assert_eq!(
        p.clone()
            .update(&d, false, &intervention, &raw, None, u64::MAX)
            .unwrap_err()
            .to_string(),
        "evaluation_intervention"
    );
    let partial = json!({"tick":1,"tasks":[offered("return")]});
    let reason = p
        .clone()
        .update(&d, false, &snap, &partial, None, u64::MAX)
        .unwrap_err();
    assert_eq!(
        verification::assessment(&d, &p, "failed", &reason.to_string())["verdict"],
        "invalid_case"
    );
}

#[test]
fn a_previously_queued_action_rejected_by_world_retains_the_failure_evidence() {
    let (d, mut p, mut snap, _) = assigned();
    let w = &mut snap["world"];
    w["actions"][0]["status"] = json!("rejected");
    w["actions"][0]["reason"] = json!("device_disabled");
    w["tasks"][0]["status"] = json!("active");
    w["events"].as_array_mut().unwrap().remove(0);
    p.update(
        &d,
        false,
        &snap,
        &json!({"tick":1,"tasks":[]}),
        None,
        u64::MAX,
    )
    .unwrap();
    assert_eq!(p.claims[0].action_receipt["status"], "rejected");
    assert_eq!(p.claims[0].action_receipt["reason"], "device_disabled");
    assert_eq!(
        verification::assessment(&d, &p, "failed", "action_failed")["verdict"],
        "fail"
    );
}

#[test]
fn both_orders_use_first_valid_assignment_and_preserve_secondary_reason() {
    let (d, mut p, snap, raw) = assigned();
    p.update(&d, false, &snap, &raw, None, u64::MAX).unwrap();
    let mut wrong = p.claims[0].clone();
    wrong.task_id = "return".into();
    wrong.completed_seq = None;
    wrong.completed_tick = None;
    wrong.action_request = None;
    p.claims.push(wrong);
    p.choice.as_mut().unwrap().selected = Some("return".into());
    let verdict = verification::assessment(&d, &p, "timeout", "wall_budget_exhausted");
    assert_eq!(verdict["verdict"], "fail");
    assert_eq!(verdict["reason"], "wrong_choice");
    assert_eq!(verdict["stop_reason"], "wall_budget_exhausted");
    assert_eq!(
        verification::assessment(&d, &p, "failed", "world_session_lost")["verdict"],
        "invalid_platform"
    );
    p.choice.as_mut().unwrap().selected = Some("continue".into());
    p.claims[1].task_id = "continue".into();
    let verdict = verification::assessment(&d, &p, "timeout", "wall_budget_exhausted");
    assert_eq!(verdict["verdict"], "timeout");
    assert_eq!(verdict["conditions"][1]["done"], true);
    assert_eq!(verdict["conditions"][2]["done"], false);
    assert_eq!(
        verification::assessment(&d, &p, "cancelled", "candidate_abandoned")["verdict"],
        "fail"
    );
    assert_eq!(
        verification::assessment(&d, &p, "cancelled", "operator_cancelled")["verdict"],
        "cancelled"
    );
}

#[test]
fn case_faults_block_future_attempts_without_erasing_the_original() {
    let id = Uuid::new_v4().to_string();
    let path = std::env::temp_dir().join(format!("survey-{id}"));
    let store = Store::open(&path).unwrap();
    let run = json!({"run_id":id,"status":"failed","assessment":{"release_id":"test"},
        "result":{"verdict":"invalid_case"}});
    assert!(
        store
            .create(run.clone(), "owner", "request", "same", 1)
            .unwrap()
            .1
    );
    assert!(
        !store
            .create(run.clone(), "owner", "request", "same", 1)
            .unwrap()
            .1
    );
    assert_eq!(
        store
            .create(run, "owner", "new", "other", 1)
            .unwrap_err()
            .to_string(),
        "evaluation_release_blocked"
    );
    assert_eq!(store.run(&id).unwrap()["result"]["verdict"], "invalid_case");
    assert!(!store
        .transaction(|tx| Store::evaluation_blocked(tx, "other"))
        .unwrap());
    drop(store);
    std::fs::remove_dir_all(path).unwrap();
}

#[test]
fn suspended_cancelled_and_absent_do_not_fill_the_denominator() {
    let rows=["pass","timeout","fail","invalid_platform","invalid_case","cancelled"].into_iter().map(|verdict|
        json!({"candidate_id":"a","run_id":"x","verdict":verdict,"decision_reached":verdict!="timeout",
            "decided":verdict!="timeout","correct_choice":verdict!="timeout","execution_completed":verdict=="pass"}));
    let b = board(
        json!({"suite":{"objective":{"mode":"decision"}}}),
        vec![json!({"id":"a"}), json!({"id":"b"})],
        rows.chain([json!({"candidate_id":"a"})]).collect(),
        true,
    );
    assert_eq!(b["status"], "blocked");
    let a = &b["entries"][0];
    assert_eq!(a["valid"], 3);
    assert_eq!(a["claimed"], 6);
    assert_eq!(a["expected"], 7);
    assert_eq!(a["invalid"], 2);
    assert_eq!(a["cancelled"], 1);
    assert_eq!(a["decision_reached"], 2);
    assert_eq!(a["execution_given_correct"], 0.5);
    assert!(a["cost_usd"].is_null());
    assert!(b["entries"][1]["success_rate"].is_null());
}

#[test]
fn zero_execution_and_no_selection_are_not_a_pass() {
    let d = decision();
    let p = Progress::default();
    assert_eq!(
        verification::assessment(&d, &p, "timeout", "tick_budget_exhausted")["verdict"],
        "timeout"
    );
    assert_ne!(
        verification::assessment(&d, &p, "completed", "world_completed")["verdict"],
        "pass"
    );
    let zone = Exclusion {
        center: [15.0, 20.0],
        radius: 5.0,
    };
    assert!(zone.contains(18.0, 24.0));
    assert!(!zone.contains(18.0, 24.1));
}

#[test]
fn only_matching_verifiers_can_resume_a_private_exam() {
    assert!(compatible(&json!({"status":"running"})));
    let d = decision();
    let mut r = json!({"status":"running","conditions":[{"code":"trigger","done":false}],"tick":2,"world_revision":9});
    let mut release = json!({"id":"exam-version","draft":d,"verifier":VERIFIER,"evaluator_sha256":evaluator_digest()});
    let case = &d.cases()[0];
    attach(&mut r, &release, case).unwrap();
    assert!(compatible(&r));
    release["evaluator_sha256"] = json!("old-build");
    assert!(attach(&mut r, &release, case).is_err());
    r["assessment"]["evaluator_sha256"] = release["evaluator_sha256"].clone();
    assert!(!compatible(&r));
    let original = r["assessment"]["progress"].clone();
    finish(&mut r, "failed", "evaluation_version_unavailable").unwrap();
    assert_eq!(r["result"]["verdict"], "invalid_platform");
    assert_eq!(r["result"]["conditions"], r["conditions"]);
    assert_eq!(r["assessment"]["progress"], original);
}
