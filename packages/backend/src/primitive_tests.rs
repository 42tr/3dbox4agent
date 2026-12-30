//! Exercise the same typed owner used by the HTTP service. Restoring after
//! every tick catches conflicts between live intentions and journal snapshots.
use crate::scenes::scene;
use box_physics::Simulation;
use serde_json::{json, Value};

fn fixture(id: &str) -> Value {
    scene(&json!({"sceneId":id})).unwrap()
}
fn simulation(template: &Value) -> Simulation {
    Simulation::create(
        template,
        &json!({"dispatchMode":"external","executionMode":"primitive","seed":42}),
    )
    .unwrap()
}
fn advance(sim: &mut Simulation, count: usize) -> Value {
    for _ in 0..count {
        sim.step().unwrap();
        let w = sim.snapshot().unwrap();
        *sim = Simulation::restore(&w)
            .unwrap_or_else(|e| panic!("restore tick {} failed {e}", w["tick"]));
        assert_eq!(w, sim.snapshot().unwrap());
    }
    sim.snapshot().unwrap()
}

#[test]
fn garden_dispatch_and_actions_never_plan_a_route() {
    let scene = fixture("garden-maze-v1");
    let agent = "rover-1";
    for mode in ["auto", "agent", "primitive"] {
        for physics in ["kinematic", "rapier"] {
            let mut sim = Simulation::create(
                &scene,
                &json!({"seed":42,"executionMode":mode,"physicsMode":physics}),
            )
            .unwrap();
            let w = advance(&mut sim, 6);
            assert_eq!(w["executionMode"], "primitive");
            let rover = &w["agents"][0];
            assert_eq!(rover["status"], "assigned");
            assert_eq!(rover["route"], json!([]));
            assert_eq!(rover["distance"].as_f64(), Some(0.));
            let view = sim.agent_observation(agent).unwrap();
            assert_eq!(view["directionOnly"], true);
            assert_eq!(view["assignedTasks"][0]["withinReach"], false);
            assert!(view["self"]["returnEnergyEstimate"].is_null());
            assert!(view["moves"]
                .as_array()
                .unwrap()
                .iter()
                .all(|m| m["bearingDeg"] != 90));
            let submit = |sim: &mut Simulation, mut action: Value| {
                let tick = sim.tick();
                action["requestId"] = format!("drive-{tick}").into();
                action["targetTick"] = (tick + 1).into();
                action["expiresTick"] = (tick + 20).into();
                sim.command("actions", agent, &action).unwrap()
            };
            for invalid in [
                json!({"type":"execute_task","taskId":"rose"}),
                json!({"type":"move","target":{"x":68,"y":176}}),
                json!({"type":"move","target":{"x":68,"y":176},"direction":{"bearingDeg":0,"distanceM":12}}),
            ] {
                assert_eq!(
                    submit(&mut sim, invalid)["reason"],
                    "maze_direction_required"
                );
            }
            let move_north = json!({"type":"move","direction":{"bearingDeg":0,"distanceM":12}});
            assert_eq!(submit(&mut sim, move_north)["ok"], true);
            let w = advance(&mut sim, 3);
            assert_eq!(w["actions"][0]["status"], "completed", "{physics}");
            let rover = &w["agents"][0];
            assert_eq!(rover["x"].as_f64(), Some(128.));
            assert_eq!(rover["y"].as_f64(), Some(236.));
            assert_eq!(rover["route"], json!([]));
            assert_eq!(
                submit(&mut sim, json!({"type":"charge"}))["reason"],
                "maze_direction_required"
            );
            // The hedge to the east is close. A blocked move must never turn.
            let blocked = json!({"type":"move","direction":{"bearingDeg":90,"distanceM":24}});
            assert_eq!(submit(&mut sim, blocked)["ok"], true);
            let w = advance(&mut sim, 5);
            assert_eq!(w["actions"][1]["status"], "failed", "{physics}");
            let rover = &w["agents"][0];
            assert!(rover["x"].as_f64().unwrap() < 132.);
            assert!((rover["y"].as_f64().unwrap() - 236.).abs() < 1e-4);
            assert_eq!(rover["route"], json!([]));
            assert_eq!(rover["status"], "assigned");
        }
    }
}

#[test]
fn garden_blocked_segments_do_not_reroute_or_resume_by_themselves() {
    let scene = fixture("garden-maze-v1");
    for physics in ["kinematic", "rapier"] {
        let mut sim = Simulation::create(
            &scene,
            &json!({"seed":42,"dispatchMode":"external","physicsMode":physics}),
        )
        .unwrap();
        let intent = json!({"type":"move","direction":{"bearingDeg":270,"distanceM":24},
            "requestId":"west","targetTick":1,"expiresTick":21});
        assert_eq!(
            sim.command("actions", "rover-1", &intent).unwrap()["ok"],
            true
        );
        let moving = advance(&mut sim, 1);
        assert_eq!(moving["actions"][0]["status"], "accepted");
        let block = json!({"rect":{"x":112,"y":246,"w":3,"h":4},"duration":4});
        let result = sim.command("roadblock", "", &block).unwrap();
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["replanned"], 0);
        assert_eq!(result["waiting"], 0);
        let stopped = advance(&mut sim, 2);
        let rover = &stopped["agents"][0];
        assert_eq!(stopped["actions"][0]["status"], "failed");
        // The geometric clip ends short of the target. Rapier can instead
        // report contact before reaching that endpoint.
        let reason = stopped["actions"][0]["reason"].as_str().unwrap();
        assert!(
            reason == "movement_blocked" || physics == "rapier" && reason == "collision_blocked"
        );
        assert!(rover["x"].as_f64().unwrap() > 115.);
        assert!((rover["y"].as_f64().unwrap() - 248.).abs() < 1e-4);
        assert_eq!(rover["route"], json!([]));
        let reopened = advance(&mut sim, 5);
        assert_eq!(reopened["agents"][0]["x"], rover["x"]);
        assert_eq!(reopened["agents"][0]["y"], rover["y"]);
    }
}

#[test]
fn garden_oblique_driving_keeps_the_commanded_bearing() {
    let scene = fixture("garden-maze-v1");
    for bearing in [12, 36, 55, 81, 130, 224, 289, 315, 355] {
        let mut sim = Simulation::create(
            &scene,
            &json!({"dispatchMode":"external","physicsMode":"rapier","seed":42}),
        )
        .unwrap();
        let intent = json!({"type":"move","direction":{"bearingDeg":bearing,"distanceM":10},
            "requestId":"oblique","targetTick":1,"expiresTick":21});
        let response = sim.command("actions", "rover-1", &intent).unwrap();
        assert_eq!(response["ok"], true, "{response}");
        let w = advance(&mut sim, 3);
        let rover = &w["agents"][0];
        let angle = f64::from(bearing).to_radians();
        let dx = rover["x"].as_f64().unwrap() - 128.;
        let dy = rover["y"].as_f64().unwrap() - 248.;
        // The replay contract allows at most 10 micrometres of lateral drift.
        let drift = dx * angle.cos() + dy * angle.sin();
        assert!(
            drift.abs() < 1e-5,
            "{bearing}°: {drift}m drift after {dx}, {dy}"
        );
        assert_eq!(rover["route"], json!([]));
    }
}

#[test]
fn garden_can_charge_in_place() {
    let mut w = simulation(&fixture("garden-maze-v1")).snapshot().unwrap();
    w["agents"][0]["battery"] = json!(60.);
    let mut sim = Simulation::restore(&w).unwrap();
    let intent = json!({"type":"charge","requestId":"at-station","targetTick":1,"expiresTick":21});
    assert_eq!(
        sim.command("actions", "rover-1", &intent).unwrap()["ok"],
        true
    );
    let charging = advance(&mut sim, 3);
    let rover = &charging["agents"][0];
    assert!(rover["battery"].as_f64().unwrap() > 60.);
    assert_eq!(rover["distance"].as_f64(), Some(0.));
    assert_eq!(rover["route"], json!([]));
}

#[test]
fn direction_is_clipped_and_idempotent() {
    let mut scene = fixture("industrial-park-v1");
    scene["agents"][1]["spawnArea"] = json!({"x":20,"y":30,"w":2,"h":18});
    scene["obstacles"] = json!([{"id":"wall","x":30,"y":26,"w":2,"h":30,"height":5}]);
    let mut sim = simulation(&scene);
    let agent = "vehicle-1";
    let mut intent = json!({"requestId":"straight","type":"move","direction":{"bearingDeg":90,"distanceM":20},"targetTick":1,"expiresTick":20});
    let v = sim.command("actions", agent, &intent).unwrap();
    assert_eq!(v["ok"], true, "{v}");
    let w = advance(&mut sim, 10);
    let action = &w["actions"][0];
    assert_eq!(action["status"], "failed", "{action}");
    assert_eq!(action["reason"], "movement_blocked");
    assert!((action["result"]["position"]["x"].as_f64().unwrap() - 29.199).abs() < 1e-5);
    let receipt = sim.command("actions", agent, &intent).unwrap();
    assert_eq!(receipt["duplicate"], true);
    assert_eq!(&receipt["action"], action);
    intent["direction"]["bearingDeg"] = 80.into();
    assert_eq!(
        sim.command("actions", agent, &intent).unwrap()["reason"],
        "request_id_conflict"
    );
    intent["direction"]["bearingDeg"] = 360.into();
    assert_eq!(
        sim.command("actions", agent, &intent).unwrap()["reason"],
        "invalid_action"
    );
    assert_eq!(w, sim.snapshot().unwrap());
}
#[test]
fn terrain_scan_points_belong_to_the_observing_rover() {
    let mut scene = fixture("lunar-materials-v1");
    scene["agents"][0]["spawnArea"] = json!({"x":10,"y":20,"w":2,"h":16});
    scene["obstacles"] = json!([{"id":"wall","x":22,"y":5,"w":3,"h":60,"height":6}]);
    scene["heightfield"] = json!({"rows":2,"cols":2,"heights":[0,2,1,3],"maxSlopeDegrees":20});
    let mut sim = simulation(&scene);
    let scan = json!({"requestId":"scan","type":"scan","survey":{"mode":"terrain_scan","bearingDeg":90,"radiusM":20},"targetTick":1,"expiresTick":10});
    let receipt = sim.command("actions", "rover-1", &scan).unwrap();
    assert_eq!(receipt["ok"], true, "{receipt}");
    let w = advance(&mut sim, 3);
    let points = w["actions"][0]["result"]["points"].as_array().unwrap();
    assert!(points.len() > 4);
    assert!(points.iter().all(
        |p| p["position"][0].as_f64().unwrap() < 22.0 && p["slopeDeg"].as_f64().unwrap() > 0.0
    ));
    let evidence = json!({"requestId":"bad-report","scanRequestId":"scan"});
    assert_eq!(
        sim.command("evidence", "rover-1", &evidence).unwrap()["reason"],
        "scan_not_available"
    );
    let mark = json!({"requestId":"point","type":"scan","survey":{"mode":"mark_access_point","scanRequestId":"scan","pointIndex":0},"targetTick":4,"expiresTick":15});
    for id in ["rover-1", "rover-2"] {
        assert_eq!(sim.command("actions", id, &mark).unwrap()["ok"], true)
    }
    let w = advance(&mut sim, 3);
    assert_eq!(w["actions"][1]["result"]["kind"], "access_point");
    assert_eq!(w["actions"][2]["reason"], "survey_point_unavailable");
}
fn flight_scene(overlap: bool) -> Value {
    let mut scene = fixture("industrial-park-v1");
    scene["agents"] = json!([
        {"role":"drone","label":"无人机","count":1,"speed":3.8,"capabilities":["inspect","confirm"],"spawnArea":{"x":20,"y":30,"w":1,"h":1}},
        {"role":"vehicle","label":"运输车","count":1,"speed":3.0,"capabilities":["deliver"],"spawnArea":{"x":if overlap{20}else{60},"y":30,"w":1,"h":1}}
    ]);
    scene["obstacles"] = json!([{"id":"wall","x":28,"y":25,"w":5,"h":10,"height":40}]);
    scene
}
fn submit_move(sim: &mut Simulation, request: &str, mut input: Value) -> Value {
    let tick = sim.tick();
    input["requestId"] = request.into();
    input["type"] = "move".into();
    input["targetTick"] = (tick + 1).into();
    input["expiresTick"] = (tick + 40).into();
    let receipt = sim.command("actions", "drone-1", &input).unwrap();
    assert_eq!(receipt["ok"], true, "{receipt}");
    input
}
fn fly(sim: &mut Simulation, request: &str, input: Value) -> Value {
    let intent = submit_move(sim, request, input);
    for _ in 0..40 {
        let w = advance(sim, 1);
        let action = w["actions"].as_array().unwrap().last().unwrap();
        if !matches!(action["status"].as_str(), Some("pending" | "accepted")) {
            let receipt = sim.command("actions", "drone-1", &intent).unwrap();
            assert_eq!(receipt["duplicate"], true, "{receipt}");
            assert_eq!(&receipt["action"], action);
            return action.clone();
        }
    }
    panic!("timed out {request}")
}
#[test]
fn vertical_flight_detour_and_collision() {
    let mut sim = simulation(&flight_scene(false));
    let up = fly(&mut sim, "rise", json!({"vertical":{"deltaM":5}}));
    assert_eq!(up["updatedTick"], 3);
    assert_eq!(up["result"]["position"]["z"], 21.);
    let limit = fly(&mut sim, "high", json!({"vertical":{"deltaM":20}}));
    assert_eq!(limit["reason"], "flight_height_limit");
    let via = fly(&mut sim, "via", json!({"target":{"x":40,"y":30,"z":16}}));
    assert_eq!(via["status"], "completed", "{via}");
    assert!(via["result"]["completedM"].as_f64().unwrap() > 21.);
    let mut sim = simulation(&flight_scene(true));
    let hit = fly(&mut sim, "hit", json!({"vertical":{"deltaM":-14}}));
    assert_eq!(hit["reason"], "collision_blocked", "{hit}");
    assert!((hit["result"]["position"]["z"].as_f64().unwrap() - 3.1).abs() < 1e-5);
    assert_eq!(sim.snapshot().unwrap()["collisionContacts"], 1);
}
#[test]
fn land_hover_cancel_and_takeoff() {
    let mut sim = simulation(&flight_scene(false));
    assert_eq!(
        fly(&mut sim, "up", json!({"flightControl":{"mode":"takeoff"}}))["reason"],
        "already_airborne"
    );
    assert_eq!(
        fly(
            &mut sim,
            "roof",
            json!({"flightControl":{"mode":"land","x":30,"y":31}})
        )["reason"],
        "landing_site_unavailable"
    );
    submit_move(
        &mut sim,
        "wait",
        json!({"flightControl":{"mode":"hover","durationTicks":4}}),
    );
    let w = advance(&mut sim, 2);
    assert_eq!(w["actions"][2]["result"]["heldTicks"], 2);
    let cancel = sim
        .command("cancel", "drone-1", &json!({"requestId":"wait"}))
        .unwrap();
    assert_eq!(cancel["ok"], true, "{cancel}");
    let land = fly(
        &mut sim,
        "down",
        json!({"flightControl":{"mode":"land","x":25,"y":34}}),
    );
    assert_eq!(land["result"]["position"]["z"], 0.8);
    assert_eq!(sim.snapshot().unwrap()["agents"][0]["landed"], true);
    assert_eq!(
        fly(&mut sim, "taxi", json!({"target":{"x":26,"y":34}}))["reason"],
        "takeoff_required"
    );
    let lift = fly(
        &mut sim,
        "lift",
        json!({"flightControl":{"mode":"takeoff"}}),
    );
    assert_eq!(lift["result"]["position"]["z"], 8.);
    assert!(sim.snapshot().unwrap()["agents"][0].get("landed").is_none());
    let wait = fly(
        &mut sim,
        "stay",
        json!({"flightControl":{"mode":"hover","durationTicks":3}}),
    );
    assert_eq!(wait["result"]["heldTicks"], 3);
}
fn give(sim: &mut Simulation, agent: &str, task: &str) {
    let receipt = sim
        .command("assign", "", &json!({"taskId":task,"agentId":agent}))
        .unwrap();
    assert_eq!(receipt["ok"], true, "{receipt}");
}
fn revoke(sim: &mut Simulation, agent: &str, task: &str) {
    let w = sim.snapshot().unwrap();
    let assigned = w["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == task)
        .unwrap();
    let receipt=sim.command("revocations","",&json!({"taskId":task,"agentId":agent,"requestId":format!("rev-{}",sim.tick()),"observedTick":sim.tick(),"assignmentId":assigned["assignmentId"]})).unwrap();
    assert_eq!(receipt["revocation"]["status"], "accepted", "{receipt}");
}
fn queue(sim: &mut Simulation, agent: &str, mut intent: Value) -> Value {
    let tick = sim.tick();
    intent["requestId"] = format!("a-{tick}").into();
    intent["targetTick"] = (tick + 1).into();
    intent["expiresTick"] = (tick + 80).into();
    let result = sim.command("actions", agent, &intent).unwrap();
    assert_eq!(result["ok"], true, "{intent} {result}");
    intent
}
fn run_action(sim: &mut Simulation, agent: &str, input: Value, reason: Option<&str>) -> Value {
    let intent = queue(sim, agent, input);
    for _ in 0..90 {
        let w = advance(sim, 1);
        let action = w["actions"].as_array().unwrap().last().unwrap();
        if !matches!(action["status"].as_str(), Some("pending" | "accepted")) {
            assert_eq!(action["reason"].as_str(), reason, "{action}");
            if reason.is_none() {
                assert_eq!(action["status"], "completed", "{action}")
            }
            let dup = sim.command("actions", agent, &intent).unwrap();
            assert_eq!(dup["duplicate"], true, "{dup}");
            assert_eq!(&dup["action"], action);
            return action.clone();
        }
    }
    panic!("action timeout {intent}")
}
fn assigned(sim: &Simulation, agent: &str, task: &str) -> Value {
    let v = sim.agent_observation(agent).unwrap();
    assert_eq!(v["taskOperationsAvailable"], true);
    v["assignedTasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == task)
        .unwrap()
        .clone()
}
fn approach(sim: &mut Simulation, agent: &str, task: &str, offset: Option<[f64; 2]>) {
    let t = assigned(sim, agent, task);
    if t["withinReach"] == true && offset.is_none() {
        return;
    }
    let point = t
        .get("approachPoint")
        .filter(|p| p.is_array())
        .unwrap_or(&t["waypoint"]);
    let [dx, dy] = offset.unwrap_or_default();
    let x = point[0].as_f64().unwrap() + dx;
    let y = point[1].as_f64().unwrap() + dy;
    run_action(
        sim,
        agent,
        json!({"type":"move","target":{"x":x,"y":y}}),
        None,
    );
    assert_eq!(assigned(sim, agent, task)["withinReach"], true);
}
fn work(
    sim: &mut Simulation,
    agent: &str,
    task: &str,
    operation: &str,
    reason: Option<&str>,
) -> Value {
    let mut input = json!({"type":"work_task","taskId":task});
    if !operation.is_empty() {
        input["operation"] = operation.into();
        if reason.is_none() {
            let work = assigned(sim, agent, task);
            assert_eq!(work["workOperation"]["operation"], operation, "{work}");
            assert!(work["workOperation"]["reason"].is_null(), "{work}");
        }
    }
    run_action(sim, agent, input, reason)
}

#[test]
fn maintenance_operations_survive_revocation_fault_and_recovery() {
    let mut scene = fixture("industrial-park-v2");
    scene["obstacles"] = json!([]);
    for group in scene["agents"].as_array_mut().unwrap() {
        let (x, y, count) = match group["role"].as_str().unwrap() {
            "drone" => (100, 72, 1),
            "vehicle" => (42, 94, 2),
            "robot" => (148, 125, 2),
            _ => unreachable!(),
        };
        group["spawnArea"] = json!({"x":x,"y":y,"w":8,"h":4});
        group["count"] = count.into();
    }
    let sim = &mut simulation(&scene);
    for task in ["inspect", "confirm"] {
        give(sim, "drone-1", task);
        approach(sim, "drone-1", task, None);
        work(sim, "drone-1", task, "", None);
    }
    let (agent, task) = ("vehicle-1", "deliver");
    give(sim, agent, task);
    approach(sim, agent, task, None);
    work(sim, agent, task, "load", Some("operation_out_of_order"));
    work(sim, agent, task, "dock_pickup", None);
    approach(sim, agent, task, Some([1., 0.]));
    approach(sim, agent, task, Some([0., 0.]));
    work(sim, agent, task, "load", Some("operation_out_of_order"));
    work(sim, agent, task, "dock_pickup", None);
    work(sim, agent, task, "", Some("operation_required"));
    let intent = queue(
        sim,
        agent,
        json!({"type":"work_task","taskId":task,"operation":"load"}),
    );
    let w = advance(sim, 2);
    assert_eq!(
        w["actions"].as_array().unwrap().last().unwrap()["progress"],
        2
    );
    assert_eq!(
        sim.command("cancel", agent, &json!({"requestId":intent["requestId"]}))
            .unwrap()["ok"],
        true
    );
    assert_eq!(sim.snapshot().unwrap()["part"]["location"], "warehouse");
    work(sim, agent, task, "load", None);
    revoke(sim, agent, task);
    assert_eq!(sim.snapshot().unwrap()["part"]["location"], "ground");
    run_action(
        sim,
        agent,
        json!({"type":"move","target":{"x":66,"y":107}}),
        None,
    );
    let agent = "vehicle-2";
    give(sim, agent, task);
    approach(sim, agent, task, None);
    for op in ["dock_pickup", "load"] {
        work(sim, agent, task, op, None);
    }
    approach(sim, agent, task, Some([-3., 0.]));
    for op in ["dock_delivery", "unload"] {
        work(sim, agent, task, op, None);
    }
    assert_eq!(sim.snapshot().unwrap()["part"]["location"], "ground");
    revoke(sim, agent, task);
    give(sim, agent, task);
    let receipt = work(sim, agent, task, "handoff", None);
    assert_eq!(receipt["result"]["quantity"], 1);
    assert_eq!(sim.snapshot().unwrap()["part"]["location"], "site");
    let (agent, task) = ("robot-1", "repair");
    give(sim, agent, task);
    approach(sim, agent, task, Some([0., -3.]));
    work(sim, agent, task, "install", Some("operation_out_of_order"));
    for op in ["diagnose", "remove", "install"] {
        work(sim, agent, task, op, None);
    }
    work(sim, agent, task, "install", Some("operation_out_of_order"));
    let w = sim.snapshot().unwrap();
    assert_eq!(w["part"]["location"], "consumed");
    assert_eq!(w["asset"]["condition"], "fault");
    let fault = sim.command("fault", "", &json!({"agentId":agent})).unwrap();
    assert_eq!(fault["ok"], true, "{fault}");
    let agent = "robot-2";
    give(sim, agent, task);
    approach(sim, agent, task, Some([0., 3.]));
    assert_eq!(
        work(sim, agent, task, "self_test", None)["result"]["passed"],
        true
    );
    assert_eq!(sim.snapshot().unwrap()["asset"]["condition"], "repaired");
    give(sim, "drone-1", "verify");
    approach(sim, "drone-1", "verify", None);
    work(sim, "drone-1", "verify", "", None);
    let w = sim.snapshot().unwrap();
    assert_eq!(w["asset"]["condition"], "operational");
    assert_eq!(w["done"], true);
    assert_eq!(w["failed"], false);
    assert_eq!(
        w["actions"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|a| a["operation"] == "install" && a["status"] == "completed")
            .count(),
        1
    );
}
fn sample_scene(count: u32) -> Value {
    let mut scene = fixture("lunar-materials-v1");
    let mut rover = scene["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["role"] == "rover")
        .unwrap()
        .clone();
    rover["count"] = 2.into();
    rover["spawnArea"] = json!({"x":10,"y":20,"w":2,"h":8});
    scene["agents"] = json!([rover]);
    scene["obstacles"] = json!([{"id":"wall","x":22,"y":5,"w":3,"h":60,"height":6}]);
    scene["terrain"] = json!([]);
    scene["heightfield"] = json!({"rows":2,"cols":2,"heights":[0,2,1,3],"maxSlopeDegrees":20});
    scene["communication"]["lossRate"] = 0.into();
    scene["communication"]["delay"] = 2.into();
    scene["materials"] = json!([{"id":"sample-case","name":"采样容器","quantity":count}]);
    let sample = scene["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == "sample")
        .unwrap();
    let tasks: Vec<_> = (1..=count)
        .map(|i| {
            let mut t = sample.clone();
            t["id"] = format!("sample-{i}").into();
            t["target"] = json!([if i == 1 { 17 } else { 16 }, 22]);
            t["duration"] = 4.into();
            t["dependsOn"] = json!([]);
            t
        })
        .collect();
    scene["tasks"] = tasks.into();
    scene
}
#[test]
fn sample_slots_and_assignment_are_per_rover() {
    let sim = &mut simulation(&sample_scene(5));
    run_action(
        sim,
        "rover-1",
        json!({"type":"move","target":{"x":16,"y":22}}),
        None,
    );
    for i in 1..=4 {
        let id = format!("sample-{i}");
        give(sim, "rover-1", &id);
        work(
            sim,
            "rover-1",
            &id,
            if i == 4 { "" } else { "collect_sample" },
            None,
        );
    }
    assert_eq!(
        sim.agent_observation("rover-1").unwrap()["samples"]
            .as_array()
            .unwrap()
            .len(),
        4
    );
    assert_eq!(
        sim.agent_observation("rover-2").unwrap()["samples"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        sim.snapshot().unwrap()["materials"]["stock"][0]["remaining"],
        1
    );
    let receipt = sim
        .command(
            "assign",
            "",
            &json!({"taskId":"sample-5","agentId":"rover-1"}),
        )
        .unwrap();
    assert_eq!(receipt["reason"], "sample_slots_full", "{receipt}");
    give(sim, "rover-2", "sample-5");
}
#[test]
fn explicit_sample_waits_for_report_delivery_or_timeout() {
    for delay in [0, 119, 120] {
        let sim = &mut simulation(&sample_scene(1));
        give(sim, "rover-1", "sample-1");
        approach(sim, "rover-1", "sample-1", None);
        let receipt = work(sim, "rover-1", "sample-1", "collect_sample", None);
        assert_eq!(receipt["result"]["sampleId"], "sample-1");
        assert_eq!(receipt["progress"], 4);
        assert!(!sim.done());
        let report = json!({"taskId":"sample-1","requestId":"report"});
        assert_eq!(
            sim.command("sample-reports", "rover-2", &report).unwrap()["reason"],
            "sample_not_available"
        );
        if delay > 0 {
            advance(sim, 119);
            assert!(!sim.done())
        }
        if delay == 120 {
            advance(sim, 1);
            assert!(sim.done());
            continue;
        }
        let sent = sim.command("sample-reports", "rover-1", &report).unwrap();
        assert_eq!(sent["report"]["status"], "pending", "{sent}");
        advance(sim, 1);
        assert!(!sim.done());
        let w = advance(sim, 1);
        assert!(sim.done());
        assert_eq!(w["sampleReports"][0]["status"], "delivered");
    }
}
