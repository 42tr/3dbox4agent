//! Telemetry is projected from the querying actor's scoped observation only.
use super::camera::{mobility, origin};
use crate::common::*;
use serde_json::{json, Value};
fn delta(a: &Value, b: &Value) -> (f64, f64) {
    let dx = n(&a["x"]) - n(&b["x"]);
    let dy = n(&a["y"]) - n(&b["y"]);
    (dx.hypot(dy), (dx.atan2(-dy).to_degrees() + 360.) % 360.)
}
fn pose(w: &Value, a: &Value, previous: &Value) -> Value {
    let mut p = select(a, &["x", "y"]);
    let sample = box_physics::ground_sample(&w["heightfield"], n(&a["x"]), n(&a["y"]));
    let air = mobility(a) == "air";
    if air {
        p["z"] = origin(w, a)["z"].clone();
        p["heightAboveGroundM"] = (n(&p["z"]) - sample[0]).into();
    } else if w["heightfield"].is_object() && mobility(a) == "ground" {
        p["z"] = sample[0].into();
        p["slopeDeg"] = sample[1].into()
    }
    if let Some(prior) = array(&previous["agents"])
        .iter()
        .find(|p| p["id"] == a["id"])
    {
        let elapsed = n(&w["tick"]) - n(&previous["tick"]);
        if elapsed > 0. {
            let (distance, course) = delta(a, prior);
            p["speedMPerTick"] =
                ((n(&a["distance"]) - n(&prior["distance"])).max(0.) / elapsed).into();
            if air {
                p["verticalSpeedMPerTick"] =
                    ((n(&p["z"]) - n(&origin(previous, prior)["z"])) / elapsed).into()
            }
            if distance > 1e-6 {
                p["courseDeg"] = course.into()
            }
        }
    }
    p
}
fn water(w: &Value, a: &Value) -> Value {
    let contains = |r: &&Value| {
        (n(&r["x"])..=n(&r["x"]) + n(&r["w"])).contains(&n(&a["x"]))
            && (n(&r["y"])..=n(&r["y"]) + n(&r["h"])).contains(&n(&a["y"]))
    };
    let region = array(&w["surfaceDomain"]["water"])
        .iter()
        .find(contains)
        .map(|r| select(r, &["id", "name"]));
    let zones:Vec<_>=array(&w["terrain"]).iter().filter(contains).map(|z|{
        let effect=array(&w["terrainEffects"]).iter().find(|e|e["zoneId"]==z["id"]).unwrap_or(&Value::Null);
        let factor=|k:&str|n(&z[k])*effect[k].as_f64().unwrap_or(1.);
        json!({"id":z["id"],"name":z["name"],"speedFactor":factor("speedFactor"),"energyFactor":factor("energyFactor"),"effectUntilTick":effect["untilTick"]})
    }).collect();
    json!({"source":"simulation","region":region,"zones":zones})
}
fn active(a: &&Value) -> bool {
    matches!(s(&a["status"]), "pending" | "accepted")
}
fn has(a: &Value, cap: &str) -> bool {
    array(&a["capabilities"]).iter().any(|v| v == cap)
}
fn actions(
    w: &Value,
    a: &Value,
    v: &Value,
    task: &Value,
    flight: Option<&str>,
    pose: &Value,
    away: bool,
) -> Value {
    let mut list = Vec::new();
    let mut add = |name: &str, kind: &str, params: Value, reason: Option<&str>| {
        let mut action =
            json!({"name":name,"type":kind,"parameters":params,"available":reason.is_none()});
        if let Some(r) = reason {
            action["reason"] = r.into()
        }
        list.push(action)
    };
    let size = w["worldSize"].as_f64().unwrap_or(100.);
    let assigned = a["status"] == "assigned" && task.is_object();
    let idle = a["status"] == "idle";
    let primitive = w["executionMode"] == "primitive";
    let pending: Vec<_> = array(&v["actions"])
        .iter()
        .filter(active)
        .map(|a| &a["requestId"])
        .collect();
    let unavailable = v["sessionError"]
        .as_str()
        .or((w["done"] == true).then_some("world_finished"))
        .or((a["disabled"] == true).then_some("agent_unavailable"));
    let base = unavailable.or((!pending.is_empty()).then_some("action_pending"));
    let mobile = idle || assigned && primitive;
    let low = (n(&a["battery"]) <= 5.).then_some("low_battery");
    let movement = base.or((!mobile).then_some("agent_unavailable")).or(low);
    let airborne = movement.or(flight
        .filter(|&v| v != "airborne")
        .map(|_| "takeoff_required"));
    let coord = json!({"minimum":0,"maximum":size});
    let direction_only = w["sceneId"] == box_physics::GARDEN_MAZE_ID;
    if !direction_only {
        add(
            "move_to",
            "move",
            json!({"target":{"x":coord,"y":coord}}),
            airborne,
        );
    }
    if w["physicsMode"] == "kinematic" || direction_only {
        let (min, max) = box_physics::direction_range(s(&a["role"]), mobility(a));
        add(
            "move_direction",
            "move",
            json!({"direction":{"bearingDeg":{"minimum":0,"exclusiveMaximum":360},"distanceM":{"minimum":min,"maximum":max}}}),
            airborne,
        );
        if let Some(state) = flight {
            let clearance = n(&pose["heightAboveGroundM"]);
            let up = (35. - clearance).clamp(0., 20.);
            let down = (clearance - 2.).clamp(0., 20.);
            let heights = array(&w["heightfield"]["heights"]);
            let min = heights.iter().map(n).reduce(f64::min).unwrap_or(0.) + 2.;
            let max = heights.iter().map(n).reduce(f64::max).unwrap_or(0.) + 35.;
            add(
                "ascend",
                "move",
                json!({"vertical":{"deltaM":{"minimum":0.5,"maximum":up.max(0.5)}}}),
                airborne.or((up < 0.5).then_some("flight_height_limit")),
            );
            add(
                "descend",
                "move",
                json!({"vertical":{"deltaM":{"minimum":-down.max(0.5),"maximum":-0.5}}}),
                airborne.or((down < 0.5).then_some("flight_height_limit")),
            );
            add(
                "move_to_3d",
                "move",
                json!({"target":{"x":coord,"y":coord,"z":{"minimum":min,"maximum":max}}}),
                airborne,
            );
            add(
                "takeoff",
                "move",
                json!({"flightControl":{"mode":"takeoff","heightM":{"minimum":3,"maximum":15,"default":8}}}),
                movement.or((state == "airborne").then_some("already_airborne")),
            );
            let parked = (state == "landed").then_some("takeoff_required");
            add(
                "land",
                "move",
                json!({"flightControl":{"mode":"land","x":coord,"y":coord}}),
                base.or((!mobile).then_some("agent_unavailable"))
                    .or((n(&a["battery"]) <= 0.).then_some("low_battery"))
                    .or(parked),
            );
            add(
                "hover",
                "move",
                json!({"flightControl":{"mode":"hover","durationTicks":{"minimum":1,"maximum":60}}}),
                movement.or(parked),
            );
        }
    }
    let stationary = base.or((!idle).then_some("agent_unavailable")).or(low);
    if has(a, "inspect") || has(a, "confirm") {
        add("scan", "scan", json!({}), stationary)
    }
    if a["role"] == "rover"
        && mobility(a) == "ground"
        && ["inspect", "confirm", "guide", "sample"]
            .iter()
            .any(|cap| has(a, cap))
    {
        let max = n(&v["self"]["sensorRange"]).min(30.);
        add(
            "scan_terrain",
            "scan",
            json!({"survey":{"mode":"terrain_scan","bearingDeg":{"minimum":0,"exclusiveMaximum":360},"radiusM":{"minimum":2,"maximum":max}}}),
            stationary.or((max < 2.).then_some("survey_range_unavailable")),
        );
        let latest = array(&v["actions"])
            .iter()
            .filter(|a| a["result"]["kind"] == "terrain_scan")
            .rev()
            .max_by_key(|a| u(&a["updatedTick"]))
            .unwrap_or(&Value::Null);
        let indices: Vec<_> = array(&latest["result"]["points"])
            .iter()
            .enumerate()
            .filter_map(|(i, p)| (p["traversable"] == true).then_some(i))
            .collect();
        add(
            "mark_access_point",
            "scan",
            json!({"survey":{"mode":"mark_access_point","scanRequestId":latest["requestId"],"pointIndices":indices}}),
            stationary.or(indices.is_empty().then_some("survey_point_unavailable")),
        );
    }
    let can_charge = idle || assigned && w["executionMode"] != "auto";
    add(
        "charge",
        "charge",
        json!({}),
        base.or((direction_only
            && (n(&a["x"]) - n(&w["chargingStation"][0]))
                .hypot(n(&a["y"]) - n(&w["chargingStation"][1]))
                > 1e-5)
            .then_some("maze_direction_required"))
            .or((!can_charge).then_some("agent_unavailable"))
            .or((n(&a["battery"]) >= 80.).then_some("battery_sufficient"))
            .or(away.then_some("takeoff_required")),
    );
    if primitive || w["executionMode"] == "agent" {
        let kind = if primitive {
            "work_task"
        } else {
            "execute_task"
        };
        let reason = base
            .or((!assigned).then_some("task_not_assigned"))
            .or(low)
            .or((primitive && task["withinReach"] != true).then_some("out_of_reach"));
        let work = &task["workOperation"];
        if let Some(op) = work["operation"].as_str() {
            add(
                op,
                kind,
                json!({"taskId":{"values":[task["id"]]},"operation":{"values":[op]}}),
                reason.or(work["reason"].as_str()),
            )
        }
        let values: Vec<_> = task.get("id").into_iter().collect();
        add(
            kind,
            kind,
            json!({"taskId":{"values":values}}),
            reason
                .or((work["reason"] == "sample_slots_full").then_some("sample_slots_full"))
                .or(work["completed"].as_str().map(|_| "operation_required")),
        );
    }
    if !a["rescue"].is_null() && a["rescue"] != false {
        let targets:Vec<_>=array(&v["memory"]).iter().filter(|c|c["kind"]=="agent"&&c["status"]=="fault"&&u(&c["faultGeneration"])>0).map(|c|json!({"targetAgentId":c["id"],"observedTick":c["observedTick"],"faultGeneration":c["faultGeneration"],"distanceM":delta(c,a).0})).collect();
        let reason = stationary
            .or(targets.is_empty().then_some("fault_not_observed"))
            .or(targets
                .iter()
                .all(|t| n(&t["distanceM"]) > 4.)
                .then_some("out_of_reach"));
        add("rescue", "rescue", json!({"targets":targets}), reason);
    }
    add(
        "cancel_action",
        "cancel",
        json!({"requestId":{"values":pending}}),
        unavailable.or(pending.is_empty().then_some("action_not_cancellable")),
    );
    list.into()
}
pub fn snapshot(w: &Value, previous: &Value, v: &Value, rev: u64, away: bool) -> Value {
    let me = &v["self"];
    let Some(a) = array(&w["agents"]).iter().find(|a| a["id"] == me["id"]) else {
        return Value::Null;
    };
    let task=array(&v["assignedTasks"]).iter().find(|t|t["status"]=="active").and_then(|observed|{
        let t=array(&w["tasks"]).iter().find(|t|t["id"]==observed["id"]&&t["assignee"]==a["id"])?;
        let mut task=observed.clone();extend(&mut task,json!({"capability":t["capability"],"behavior":t["behavior"],"phase":t["phase"],"workTicks":a["work"],"requiredWorkTicks":t["duration"]}));Some(task)
    }).unwrap_or_default();
    let actions_log = array(&v["actions"]);
    let pending = actions_log
        .iter()
        .find(|a| a["status"] == "accepted")
        .or_else(|| actions_log.iter().find(active))
        .unwrap_or(&Value::Null);
    let mut components = json!({});
    if a["camera"]["enabled"] == true {
        components["camera"] = a["camera"].clone()
    }
    if a["deployableRelay"] == true {
        components["relay"] = true.into()
    }
    if !a["rescue"].is_null() && a["rescue"] != false {
        components["rescue"] = a["rescue"].clone()
    }
    if a["thermal"].is_object() {
        components["thermalProtection"] = true.into()
    }
    let mut profile = json!({"id":a["id"],"name":a["name"],"role":a["role"],"mobility":mobility(a),"maxSpeedMPerTick":a["speed"],"sensorRangeM":me["sensorRange"],"communicationRangeM":me["communicationRange"],"taskCapabilities":a["capabilities"],"components":components});
    let pose = pose(w, a, previous);
    let flight = (mobility(a) == "air").then(|| {
        if a["landed"] == true {
            "landed"
        } else if (1.99999999..=35.00000001).contains(&n(&pose["heightAboveGroundM"])) {
            "airborne"
        } else {
            "low_altitude"
        }
    });
    let mut status = json!({"state":a["status"],"disabled":a["disabled"],"batteryPct":a["battery"],"charging":pending["type"]=="charge"&&pending["phase"]=="charging","communicationInterrupted":me["communicationInterrupted"],"returnEnergyEstimate":me["returnEnergyEstimate"],"task":task,"activeActionId":pending["requestId"]});
    if let Some(f) = flight {
        if w["physicsMode"] == "kinematic" {
            profile["flight"] = json!({"clearanceAboveGroundM":{"minimum":2,"maximum":35},"maxVerticalSpeedMPerTick":2})
        } else {
            profile["fixedFlightZ"] = pose["z"].clone()
        }
        status["flightState"] = f.into()
    }
    if a["role"] == "vehicle" {
        profile["sparePartSlots"] = 1.into()
    }
    extend(&mut status, select(me, &["thermal"]));
    extend(&mut status, select(v, &["sessionError"]));
    let obs: Vec<_> = array(&v["memory"])
        .iter()
        .map(|c| {
            let mut o = c.clone();
            let (distance, bearing) = delta(c, a);
            if c["source"].is_null() {
                o["source"] = "device_sensor".into()
            }
            o["distanceM"] = distance.into();
            if distance > 1e-6 {
                o["bearingDeg"] = bearing.into()
            }
            o
        })
        .collect();
    let mut out = json!({"version":1,"observedTick":v["tick"],"worldRevision":rev,"source":"self","coordinateFrame":{"x":"east","y":"south","z":"up","distanceUnit":"m","bearingZero":"north","bearingDirection":"clockwise"},"profile":profile,"pose":pose,"status":status,"availableActions":actions(w,a,v,&task,flight,&pose,away),"observations":obs,"actions":actions_log});
    let loaded = w["part"]["carrierId"] == a["id"];
    if a["role"] == "vehicle" || loaded {
        out["cargo"] = json!({"load":loaded.then(||json!({"kind":"spare_part","quantity":1})),"reserved":task.is_object()&&w["part"]["reservedBy"]==task["id"]});
        if task["workOperation"]["completed"] == "unload" {
            out["cargo"]["awaitingHandoff"] = true.into()
        }
    }
    if has(a, "sample") {
        out["samples"] = json!(array(&v["samples"]))
    }
    if v["taskOperationsAvailable"] == true
        && has(a, "sample")
        && a["role"] == "rover"
        && mobility(a) == "ground"
    {
        let used = array(&v["samples"]).len();
        let capacity = box_physics::SAMPLE_CAPACITY;
        out["sampleStorage"] =
            json!({"capacity":capacity,"used":used,"available":capacity.saturating_sub(used)})
    }
    extend(&mut out, select(me, &["materialReservations"]));
    if mobility(a) == "water" {
        out["waterConditions"] = water(w, a)
    }
    if a["deployableRelay"] == true {
        out["relay"] = me["relayState"].clone();
        out["receivedMessages"] = v["inbox"].clone()
    }
    out
}
pub fn fixed(w: &Value) -> Value {
    array(&w["fixedSensors"]).iter().map(|sensor|{
        let r=&w["fixedSensorState"]["reports"][s(&sensor["id"])];
        let h=box_physics::ground_sample(&w["heightfield"],n(&sensor["x"]),n(&sensor["y"]))[0];
        json!({"id":sensor["id"],"name":sensor["name"],"source":"fixed_sensor_report","observedTick":r["observedTick"],"pose":{"x":sensor["x"],"y":sensor["y"],"z":n(&sensor["height"])+h},"profile":{"rangeM":sensor["range"],"intervalTicks":sensor["interval"],"mountHeightM":sensor["height"]},"reading":r})
    }).collect()
}
