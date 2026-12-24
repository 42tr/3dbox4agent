//! Derived metrics are built on demand, never stored in a replay frame.
use crate::common::*;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
fn rounded(x: f64) -> f64 {
    (x * 100.).round() / 100.
}
fn count(rows: &[Value], key: &str, expected: &str) -> usize {
    rows.iter().filter(|r| r[key] == expected).count()
}

fn activity(agents: &[Value], tick: u64) -> Value {
    let mut totals = json!({});
    for key in [
        "task",
        "taskWaiting",
        "manual",
        "chargeWaiting",
        "idle",
        "unavailable",
    ] {
        totals[key] = agents
            .iter()
            .map(|a| u(&a["activity"][key]))
            .sum::<u64>()
            .into();
    }
    let ticks = tick * agents.len() as u64;
    let available = ticks.saturating_sub(u(&totals["unavailable"]));
    totals["available"] = available.into();
    totals["availabilityRatio"] = json!((ticks > 0).then_some(available as f64 / ticks as f64));
    totals["activeRatio"] = json!(
        (available > 0).then(|| (n(&totals["task"]) + n(&totals["manual"])) / available as f64)
    );
    let mut groups: Vec<Value> = vec![];
    for a in agents {
        let load = u(&a["activity"]["task"]) + u(&a["activity"]["manual"]);
        if let Some(g) = groups.iter_mut().find(|g| g["role"] == a["role"]) {
            g["agents"] = (u(&g["agents"]) + 1).into();
            g["minActiveTicks"] = load.min(u(&g["minActiveTicks"])).into();
            g["maxActiveTicks"] = load.max(u(&g["maxActiveTicks"])).into();
            g["activeTicks"] = (u(&g["activeTicks"]) + load).into();
        } else {
            groups.push(json!({"role":a["role"],"agents":1,"activeTicks":load,"minActiveTicks":load,"maxActiveTicks":load}))
        }
    }
    totals["byRole"] = Value::Array(groups);
    totals
}
fn milestones(tasks: &[Value], events: &[Value]) -> Value {
    let mut rows:Vec<_>=tasks.iter().map(|t|json!({"taskId":t["id"],"firstAssignedTick":null,"firstStartedTick":null,"completedTick":null,"assignments":0,"assignmentToCompletionTicks":null})).collect();
    let index: HashMap<_, _> = tasks
        .iter()
        .enumerate()
        .map(|(i, t)| (s(&t["id"]), i))
        .collect();
    for e in events {
        let Some(&i) = index.get(s(&e["taskId"])) else {
            continue;
        };
        let entry = &mut rows[i];
        let k = match s(&e["kind"]) {
            "task_assigned" => {
                entry["assignments"] = (u(&entry["assignments"]) + 1).into();
                "firstAssignedTick"
            }
            "task_work_started" => "firstStartedTick",
            "task_completed" => "completedTick",
            _ => continue,
        };
        if entry[k].is_null() {
            entry[k] = e["tick"].clone()
        }
    }
    for v in &mut rows {
        if let (Some(a), Some(b)) = (v["firstAssignedTick"].as_u64(), v["completedTick"].as_u64()) {
            v["assignmentToCompletionTicks"] = b.saturating_sub(a).into()
        }
    }
    Value::Array(rows)
}
fn recovery(events: &[Value]) -> Value {
    let mut records = Vec::new();
    let mut devices = Vec::new();
    for (i, f) in events
        .iter()
        .enumerate()
        .filter(|(_, e)| e["kind"] == "device_fault")
    {
        let Some(task) = f.get("taskId") else {
            let reset = events
                .iter()
                .find(|e| {
                    e["kind"] == "rescue_completed"
                        && e["faultSeq"] == f["seq"]
                        && e["targetAgentId"] == f["agentId"]
                })
                .unwrap_or(&Value::Null);
            devices.push(json!({"agentId":f["agentId"],"faultSeq":f["seq"],"faultTick":f["tick"],"restoredTick":reset["tick"],"restoredBy":reset["agentId"]}));
            continue;
        };
        let (mut assigned, mut started, mut completed, mut stopped) =
            (&Value::Null, &Value::Null, &Value::Null, &Value::Null);
        for e in events[i + 1..].iter().filter(|e| e["taskId"] == *task) {
            match s(&e["kind"]) {
                "device_fault" | "energy_depleted" | "low_energy_replan" | "task_revoked" => {
                    stopped = &e["kind"];
                    break;
                }
                "task_assigned" if assigned.is_null() => assigned = e,
                "task_work_started"
                    if !assigned.is_null()
                        && started.is_null()
                        && e["assignmentId"] == assigned["assignmentId"] =>
                {
                    started = e
                }
                "task_completed" if !assigned.is_null() => {
                    completed = e;
                    break;
                }
                _ => (),
            }
        }
        let delay = |v: &Value| v["tick"].as_u64().map(|n| n.saturating_sub(u(&f["tick"])));
        records.push(json!({"taskId":task,"failedAgentId":f["agentId"],"faultTick":f["tick"],"interrupted":stopped,"replacementAgentId":assigned["agentId"],"assignedTick":assigned["tick"],"startedTick":started["tick"],"completedTick":completed["tick"],"assignmentDelay":delay(assigned),"startDelay":delay(started),"completionDelay":delay(completed)}));
    }
    let total = |key: &str| records.iter().filter(|e| !e[key].is_null()).count();
    let mut out = json!({"faults":records.len(),"reassigned":total("assignedTick"),"started":total("startedTick"),"completed":total("completedTick")});
    out["records"] = Value::Array(records);
    if !devices.is_empty() {
        out["deviceOnly"] = json!({"faults":devices.len(),"restored":devices.iter().filter(|e|!e["restoredTick"].is_null()).count(),"records":devices})
    }
    out
}
fn messages(com: &Value, events: &[Value]) -> Value {
    let mut sent = HashMap::new();
    let (mut failed, mut delivered, mut hops, mut bytes, mut limited_bytes) = (0, 0, 0, 0, 0);
    let mut latency = vec![];
    let mut reasons = json!({"expired":0,"unavailable":0,"interrupted":0,"out_of_range":0,"dropped":0,"run_ended":0});
    if com["config"]["lineOfSight"] == true {
        reasons["obstructed"] = 0.into()
    }
    for e in events {
        let id = u(&e["messageId"]);
        match s(&e["kind"]) {
            "message_sent" => {
                bytes += u(&e["bytes"]);
                sent.insert(id, u(&e["tick"]));
            }
            "message_hop_transmitted" => {
                limited_bytes += u(&e["bytes"]);
                hops += 1;
            }
            "message_delivered" => {
                delivered += 1;
                if let Some(t) = sent.get(&id) {
                    latency.push(u(&e["tick"]) - t)
                }
            }
            "message_failed" => {
                failed += 1;
                if let Some(v) = reasons.get_mut(s(&e["reason"])) {
                    *v = (u(v) + 1).into()
                }
            }
            _ => (),
        }
    }
    json!({"submitted":sent.len(),"delivered":delivered,"failed":failed,"pending":array(&com["queue"]).len(),"submittedBytes":bytes,"limitedCompletedHops":hops,"limitedCompletedBytes":limited_bytes,"deliveryTicks":{"n":latency.len(),"mean":(!latency.is_empty()).then(||latency.iter().sum::<u64>() as f64/latency.len() as f64),"max":latency.iter().max()},"failureReasons":reasons})
}
pub fn metrics(w: &Value) -> Value {
    let a = array(&w["agents"]);
    let t = array(&w["tasks"]);
    let actions = array(&w["actions"]);
    let e = array(&w["events"]);
    let mut kinds = HashMap::new();
    for event in e {
        *kinds.entry(s(&event["kind"])).or_insert(0usize) += 1
    }
    let c = |kind: &str| kinds.get(kind).copied().unwrap_or_default();
    let reporting = &w["communication"]["reporting"];
    let charged = actions
        .iter()
        .filter(|a| a["type"] == "charge")
        .map(|a| n(&a["energyAdded"]))
        .sum::<f64>();
    let injected = e
        .iter()
        .filter(|e| e["kind"] == "low_energy_injected")
        .map(|e| n(&e["amount"]))
        .sum::<f64>();
    let used = a.iter().fold(0., |sum, a| {
        sum + n(&a["initialBattery"]) - n(&a["battery"])
    });
    let sum = |key: &str| a.iter().map(|v| n(&v[key])).sum::<f64>();
    let delivery = |key: &str| rounded(a.iter().map(|v| n(&v["deliveryTravel"][key])).sum());
    let mut out = json!({
        "taskMilestones":milestones(t,e),"samplesCollected":c("sample_collected"),"peerMessages":messages(&w["communication"],e),
        "boundaryInterventions":c("boundary_exit_prevented"),"footprintBoundaryExits":c("footprint_boundary_exit"),"riskZoneEntries":c("risk_zone_entered"),
        "roadblockWaitTicks":sum("roadblockWaitTicks"),"faultRecovery":recovery(e),"activity":activity(a,u(&w["tick"])),
        "deliveryTravel":{"emptyDistance":delivery("emptyDistance"),"loadedDistance":delivery("loadedDistance"),"emptyTicks":delivery("emptyTicks"),"loadedTicks":delivery("loadedTicks")},
        "completed":count(t,"status","done"),"total":t.len(),"deadlineTasks":t.iter().filter(|t|t.get("deadline").is_some()).count(),"deadlineMissed":c("deadline_missed"),
        "ticks":w["tick"],"replans":w["replans"],"revokedTasks":count(array(&w["revocations"]),"status","accepted"),"proposedTasks":count(array(&w["proposals"]),"status","accepted"),
        "evidenceDelivered":count(array(&w["evidenceReports"]),"status","delivered"),"evidenceFailed":count(array(&w["evidenceReports"]),"status","failed"),"faults":w["faults"],
        "energyDepletions":c("energy_depleted"),"relayHops":c("message_relayed"),"dispatchSent":c("dispatch_sent"),"dispatchFailed":c("dispatch_failed"),"dispatchDelivered":c("dispatch_delivered"),
        "reportSent":u(&reporting["sent"]),"reportDelivered":u(&reporting["delivered"]),"reportFailed":u(&reporting["failed"]),
        "distance":sum("distance").round(),"terrainDistance":rounded(sum("terrainDistance")),"terrainReplans":c("terrain_route_replanned"),"terrainEffectDistance":rounded(sum("terrainEffectDistance")),
        "terrainEffectAgents":e.iter().filter(|v|v["kind"]=="terrain_effect_exposure").map(|v|s(&v["agentId"])).collect::<HashSet<_>>().len(),
        "energyUsed":rounded(used-injected+charged),"energyCharged":rounded(charged),"energyInjected":rounded(injected),"collisionContacts":w["collisionContacts"]
    });
    if let Some(flow) = w.get("taskFlowState") {
        out["skipped"] = json!(array(&flow["skipped"]).len());
    }
    if let Some(materials) = w.get("materials") {
        out["materials"] = Value::Array(
            array(&materials["stock"])
                .iter()
                .map(|stock| {
                    let mut row = stock.clone();
                    let reserved = array(&materials["reservations"])
                        .iter()
                        .flat_map(|r| array(&r["items"]))
                        .filter(|i| i["id"] == row["id"])
                        .map(|i| u(&i["amount"]))
                        .sum::<u64>();
                    row["reserved"] = reserved.into();
                    row["available"] = u(&row["remaining"]).saturating_sub(reserved).into();
                    row["consumed"] = u(&row["initial"])
                        .saturating_sub(u(&row["remaining"]))
                        .into();
                    row
                })
                .collect(),
        )
    }
    if let Some(sites) = w["construction"].get("sites") {
        let sites = array(sites);
        out["construction"] = json!({"sites":sites.len(),"built":count(sites,"status","built"),"pending":count(sites,"status","planned")})
    }
    let operating:Vec<_>=a.iter().filter(|a|a.get("operatingEnergyPerTick").is_some()).map(|v|json!({"agentId":v["id"],"energyPerTick":v["operatingEnergyPerTick"],"energySpent":v["operatingState"]["energySpent"]})).collect();
    if !operating.is_empty() {
        out["operatingEnergy"] = json!({"energySpent":operating.iter().map(|v|n(&v["energySpent"])).sum::<f64>(),"agents":operating})
    }
    let thermal: Vec<_> = a.iter().filter(|a| a.get("thermal").is_some()).collect();
    if !thermal.is_empty() {
        let total = |k: &str| {
            thermal
                .iter()
                .map(|a| u(&a["thermalState"][k]))
                .sum::<u64>()
        };
        out["thermal"] = json!({"devices":thermal.len(),"protected":thermal.iter().filter(|a|a["thermalState"]["protected"]==true).count(),"trips":total("trips"),"protectionTicks":total("protectionTicks"),"peakC":thermal.iter().map(|a|n(&a["thermalState"]["peakC"])).fold(f64::NEG_INFINITY,f64::max),"limitViolations":thermal.iter().filter(|a|n(&a["thermalState"]["peakC"])>n(&a["thermal"]["limitC"])+1e-7).count()})
    }
    let rescue = a.iter().filter(|a| a.get("rescue").is_some()).count();
    if rescue > 0 {
        let rows: Vec<_> = actions.iter().filter(|a| a["type"] == "rescue").collect();
        let status = |k: &str| rows.iter().filter(|a| a["status"] == k).count();
        out["rescue"] = json!({"configuredDevices":rescue,"attempts":rows.len(),"active":status("pending")+status("accepted"),"completed":c("rescue_completed"),"failures":status("failed")+status("rejected"),"cancelled":status("cancelled"),"workTicks":rows.iter().map(|a|u(&a["progress"])).sum::<u64>()})
    }
    out
}
