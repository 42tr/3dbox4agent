//! Derive public work orders from the action log. No mutable shadow inventory.
use crate::common::*;
use serde_json::{json, Value};
use std::collections::HashMap;
const STAGES: [&str; 3] = ["deliver", "repair", "verify"];
const ORDERS: [&str; 2] = ["order-maintenance-001", "order-maintenance-002"];
const OBJECTS: [&str; 2] = ["equipment-main", "equipment-aux"];
fn lanes(w: &Value) -> usize {
    match s(&w["sceneId"]) {
        "industrial-park-v2" => 1,
        "industrial-park-contention-v1" => 2,
        _ => 0,
    }
}
fn task_id(i: usize, stage: &str) -> String {
    if i == 0 {
        stage.into()
    } else {
        format!("{stage}-aux")
    }
}
fn action_key(e: &Value) -> (&str, &str) {
    (s(&e["agentId"]), s(&e["requestId"]))
}
fn receipt(e: &Value, action: &Value) -> Value {
    let mut v = select(
        e,
        &[
            "objectId",
            "orderId",
            "stage",
            "taskId",
            "workOperation",
            "assignmentId",
            "agentId",
            "requestId",
        ],
    );
    v["operation"] = "execute".into();
    v["submittedTick"] = e["tick"].clone();
    extend(&mut v, select(action, &["status", "updatedTick", "reason"]));
    v
}
fn entry<'a>(w: &'a Value, key: &str, id: &str) -> Option<&'a Value> {
    array(&w[key]).iter().find(|x| x["id"] == id)
}
fn work(w: &Value, id: &str, obs: &Value) -> Vec<Value> {
    if w["done"] == true || !matches!(s(&w["executionMode"]), "primitive" | "agent") {
        return vec![];
    }
    let Some(a) = entry(w, "agents", id) else {
        return vec![];
    };
    let primitive = w["executionMode"] == "primitive";
    let active: Vec<_> = array(&w["actions"])
        .iter()
        .filter(|e| e["agentId"] == id && matches!(s(&e["status"]), "pending" | "accepted"))
        .collect();
    let mut jobs = Vec::new();
    for i in 0..lanes(w) {
        for stage in STAGES {
            let key = task_id(i, stage);
            let Some(t) = entry(w, "tasks", &key).filter(|t| {
                t["behavior"] == stage && t["status"] == "active" && t["assignee"] == id
            }) else {
                continue;
            };
            let mut job = json!({"objectId":OBJECTS[i],"orderId":ORDERS[i],"stage":stage,"taskId":key,"assignmentId":t["assignmentId"]});
            let seen = array(&obs["assignedTasks"])
                .iter()
                .find(|task| primitive && task["id"] == key);
            if let Some(o) = seen {
                let default = if stage == "deliver" {
                    if matches!(s(&o["phase"]), "to_pickup" | "loading") {
                        "load"
                    } else {
                        "handoff"
                    }
                } else {
                    stage
                };
                job["workOperation"] = o["workOperation"]["operation"]
                    .as_str()
                    .unwrap_or(default)
                    .into();
                job["withinReach"] = o["withinReach"].clone();
                job["waypoint"] = o["waypoint"].clone();
                if let Some(p) = o.get("approachPoint") {
                    job["approachPoint"] = p.clone()
                }
            }
            let busy = active.iter().any(|act| {
                act["taskId"] == key
                    || (act["type"] == "move" && seen.is_some_and(|o| o["withinReach"] == false))
            });
            job["readiness"] = if busy || a["disabled"] == true || a["status"] != "assigned" {
                "busy"
            } else if primitive && seen.is_none() {
                "blocked"
            } else if seen.is_some_and(|o| o["withinReach"] != true) {
                "out_of_reach"
            } else if let Some(reason) = seen.and_then(|o| o["workOperation"]["reason"].as_str()) {
                job["reason"] = reason.into();
                "blocked"
            } else {
                "ready"
            }
            .into();
            jobs.push(job);
        }
    }
    jobs
}
fn handover(w: &Value, job: &Value) -> Option<Value> {
    let mut previous = &Value::Null;
    let mut interruption = None;
    for e in array(&w["events"])
        .iter()
        .filter(|e| e["taskId"] == job["taskId"])
    {
        if e["kind"] == "task_assigned" {
            if e["assignmentId"] == job["assignmentId"] {
                return interruption;
            }
            previous = e;
            interruption = None;
        } else if interruption.is_none()
            && previous["assignmentId"].is_u64()
            && previous["agentId"] == e["agentId"]
            && matches!(
                s(&e["kind"]),
                "device_fault" | "task_revoked" | "energy_depleted" | "low_energy_replan"
            )
            && e.get("assignmentId")
                .is_none_or(|a| a == &previous["assignmentId"])
        {
            interruption = Some(
                json!({"previousAssignmentId":previous["assignmentId"],"interruptedTick":e["tick"],"reason":e["kind"]}),
            );
        }
    }
    None
}
// Only current contacts are visible to the actor. Prefer a point on the near
// side of the job, leaving room for another vehicle or the disabled carrier.
fn approach(w: &Value, a: &Value, job: &Value, nearby: &[Value]) -> Option<[f64; 2]> {
    use super::{
        camera::mobility,
        diagnostics::{can_plan, clear, free, point, rect},
    };
    let goal = point(&job["waypoint"])?;
    let start = [n(&a["x"]), n(&a["y"])];
    let size = w["worldSize"].as_f64().unwrap_or(100.);
    let mut plan = select(w, &["worldSize", "heightfield"]);
    let mut blocks: Vec<_> = array(&w["obstacles"]).iter().map(rect).collect();
    blocks.extend(box_physics::navigation_masks(w, "").ok()?);
    let mut map = blocks.clone();
    if w["surfaceDomain"].is_object() {
        map.extend(box_physics::navigation_masks(&select(w, &["surfaceDomain"]), "ground").ok()?);
    }
    if w["riskNavigation"] == "avoid" {
        map.extend(array(&w["riskZones"]).iter().map(rect))
    }
    plan["obstacles"] = map
        .iter()
        .map(|&[x, y, w, h]| json!({"x":x,"y":y,"w":w,"h":h}))
        .collect();
    let contacts: Vec<_> = nearby
        .iter()
        .filter_map(|c| {
            let (x, y) = (n(&c["x"]), n(&c["y"]));
            let ground = c["z"].as_f64().map_or_else(
                || mobility(c) != "air",
                |z| (z - 1.5 - box_physics::ground_sample(&w["heightfield"], x, y)[0]).abs() < 1.6,
            );
            ground.then_some([x, y])
        })
        .collect();
    let mut candidates: Vec<_> = point(&job["approachPoint"]).into_iter().collect();
    let distance = |p: [f64; 2], q: [f64; 2]| (p[0] - q[0]).hypot(p[1] - q[1]);
    for radius in [3.2, 1.8] {
        let mut ring = box_physics::approaches(goal, radius);
        ring.sort_by(|&p, &q| distance(p, start).total_cmp(&distance(q, start)));
        candidates.extend(ring);
    }
    candidates.push(goal);
    candidates.into_iter().find(|&p| {
        distance(p, goal) <= 4.
            && contacts.iter().all(|&q| distance(p, q) > 1.8)
            && free(p, &blocks, size, 0.)
            && clear(p, goal, &blocks, 0.)
            && can_plan(&plan, start, p)
    })
}
pub fn equipment(w: &Value, id: &str, obs: &Value) -> Value {
    let mut jobs = work(w, id, obs);
    let mut available = Vec::new();
    for job in &mut jobs {
        if job["readiness"] == "ready" {
            let mut offer = select(
                job,
                &[
                    "objectId",
                    "orderId",
                    "stage",
                    "taskId",
                    "assignmentId",
                    "workOperation",
                ],
            );
            offer["operation"] = "execute".into();
            available.push(offer);
        }
        if job["readiness"] == "out_of_reach" && matches!(s(&job["stage"]), "deliver" | "repair") {
            if let Some(a) =
                entry(w, "agents", id).filter(|a| super::camera::mobility(a) == "ground")
            {
                let target = approach(w, a, job, array(&obs["nearby"]));
                job["approachPoint"] = json!(target);
                if target.is_none() {
                    job["readiness"] = "blocked".into();
                    job["reason"] = "no_approach_point".into()
                }
            }
        }
        if let Some(h) = handover(w, job) {
            job["handover"] = h
        }
    }
    let actions: HashMap<_, _> = array(&w["actions"])
        .iter()
        .map(|e| (action_key(e), e))
        .collect();
    let commands: Vec<_> = array(&w["events"])
        .iter()
        .filter(|e| e["kind"] == "maintenance_command_submitted" && e["agentId"] == id)
        .filter_map(|e| actions.get(&action_key(e)).map(|a| receipt(e, a)))
        .collect();
    json!({"tick":w["tick"],"executionMode":w["executionMode"],"assignments":jobs,"available":available,"commands":commands})
}
pub fn prepare(w: &Value, id: &str, obs: &Value, input: &Value) -> Api<Value> {
    let invalid = || bad("invalid_equipment_command");
    if input.as_object().is_none_or(|m| {
        m.keys().any(|k| {
            !matches!(
                k.as_str(),
                "objectId"
                    | "operation"
                    | "params"
                    | "requestId"
                    | "assignmentId"
                    | "targetTick"
                    | "expiresTick"
            )
        })
    }) || s(&input["objectId"]).is_empty()
    {
        return Err(invalid());
    }
    let i = (0..lanes(w))
        .find(|&i| input["objectId"] == OBJECTS[i])
        .ok_or_else(|| err(404, "equipment_not_found"))?;
    let params = &input["params"];
    let stage = s(&params["stage"]);
    let primitive = w["executionMode"] == "primitive";
    if input["operation"] != "execute"
        || !STAGES.contains(&stage)
        || params.as_object().is_none_or(|m| {
            m.keys()
                .any(|k| !matches!(k.as_str(), "stage" | "workOperation"))
        })
        || (if primitive {
            s(&params["workOperation"]).is_empty()
        } else {
            params.get("workOperation").is_some()
        })
        || !token_id(s(&input["requestId"]), 64)
        || u(&input["assignmentId"]) < 1
        || !input["targetTick"].is_u64()
        || !input["expiresTick"].is_u64()
    {
        return Err(invalid());
    }
    if !primitive && w["executionMode"] != "agent" {
        return Err(conflict("agent_execution_required"));
    }
    let key = task_id(i, stage);
    let prior = |e: &&Value| e["agentId"] == id && e["requestId"] == input["requestId"];
    let operation = if let Some(previous) = array(&w["actions"]).iter().find(prior) {
        let old = array(&w["events"])
            .iter()
            .filter(|e| e["kind"] == "maintenance_command_submitted")
            .find(prior);
        if old.is_none_or(|e| {
            e["objectId"] != input["objectId"]
                || e["stage"] != stage
                || e["assignmentId"] != input["assignmentId"]
                || e["workOperation"] != params["workOperation"]
        }) {
            return Err(conflict("request_id_conflict"));
        }
        previous.get("operation")
    } else {
        if w["done"] == true {
            return Err(conflict("world_finished"));
        }
        let job = work(w, id, obs)
            .into_iter()
            .find(|job| job["taskId"] == key)
            .ok_or_else(|| conflict("task_not_assigned"))?;
        if job["assignmentId"] != input["assignmentId"] {
            return Err(conflict("assignment_changed"));
        }
        let seen = array(&obs["assignedTasks"])
            .iter()
            .find(|task| primitive && task["id"] == key);
        if seen.is_some_and(|o| o["withinReach"] != true) {
            return Err(conflict("out_of_reach"));
        }
        if let Some(reason) = seen.and_then(|o| o["workOperation"]["reason"].as_str()) {
            return Err(conflict(reason));
        }
        if job["readiness"] != "ready" {
            return Err(conflict("task_execution_busy"));
        }
        if job["workOperation"] != params["workOperation"] {
            return Err(conflict("operation_out_of_order"));
        }
        seen.and_then(|o| o["workOperation"].get("operation"))
    };
    let mut action = select(input, &["requestId", "targetTick", "expiresTick"]);
    action["type"] = if primitive {
        "work_task"
    } else {
        "execute_task"
    }
    .into();
    action["taskId"] = key.clone().into();
    if let Some(op) = operation {
        action["operation"] = op.clone()
    }
    let mut event = json!({"kind":"maintenance_command_submitted","message":"已提交设备工单命令","type":"info","objectId":OBJECTS[i],"orderId":ORDERS[i],"stage":stage,"taskId":key,"assignmentId":input["assignmentId"],"agentId":id,"requestId":input["requestId"]});
    if primitive {
        event["workOperation"] = params["workOperation"].clone()
    }
    Ok(json!({"action":action,"event":event}))
}
pub fn command(w: &Value, action: &Value) -> Api<Value> {
    let e = array(&w["events"])
        .iter()
        .rev()
        .find(|e| {
            e["kind"] == "maintenance_command_submitted" && action_key(e) == action_key(action)
        })
        .ok_or_else(|| err(500, "command_receipt_missing"))?;
    Ok(receipt(e, action))
}

fn project_order(
    w: &Value,
    i: usize,
    batch: &str,
    condition: &str,
    location: &str,
) -> Option<Value> {
    let ids = STAGES.map(|stage| task_id(i, stage));
    let mut complete = true;
    for (id, stage) in ids.iter().zip(STAGES) {
        let t = entry(w, "tasks", id).filter(|t| t["behavior"] == stage)?;
        complete &= t["status"] == "done";
    }
    let actions: HashMap<_, _> = array(&w["actions"])
        .iter()
        .map(|a| (action_key(a), a))
        .collect();
    let explicit = |i: usize, op: &str| {
        actions.values().any(|a| {
            a["type"] == "work_task"
                && a["status"] == "completed"
                && a["taskId"] == ids[i]
                && a["operation"] == op
        })
    };
    let installed = explicit(1, "install");
    let handed = explicit(0, "handoff");
    let mut commands = Vec::new();
    let mut receipts = HashMap::new();
    let mut executing = HashMap::new();
    let mut evidence = Vec::new();
    let mut required = [0; 4];
    let mut used = 0;
    for e in array(&w["events"])
        .iter()
        .filter(|e| u(&e["tick"]) <= u(&w["tick"]))
    {
        let key = action_key(e);
        if e["kind"] == "maintenance_command_submitted" && e["orderId"] == ORDERS[i] {
            receipts.insert(key, e);
            if let Some(a) = actions.get(&key) {
                commands.push(receipt(e, a))
            }
        } else if matches!(s(&e["actionType"]), "execute_task" | "work_task")
            && receipts.contains_key(&key)
        {
            if e["kind"] == "action_accepted" {
                executing.insert(key.0, e["requestId"].clone());
            } else if executing.get(key.0) == Some(&e["requestId"]) {
                executing.remove(key.0);
            }
        }
        let Some(a) = entry(w, "agents", key.0) else {
            continue;
        };
        let mut add = |stage: &str, slot: Option<usize>| {
            let mut mark = json!({"stage":stage,"tick":e["tick"],"seq":e["seq"],"agentId":key.0,"agentName":a["name"].as_str().unwrap_or(key.0),"taskId":e["taskId"]});
            if let Some(id) = e.get("requestId").or_else(|| {
                executing.get(key.0).filter(|req| {
                    receipts
                        .get(&(key.0, s(req)))
                        .is_some_and(|c| c["taskId"] == e["taskId"])
                })
            }) {
                mark["requestId"] = id.clone()
            }
            evidence.push(mark);
            if let Some(k) = slot {
                required[k] = evidence.len()
            }
        };
        let result = actions
            .get(&key)
            .filter(|a| {
                e["kind"] == "task_operation_completed"
                    && a["status"] == "completed"
                    && a["type"] == "work_task"
                    && a["taskId"] == e["taskId"]
                    && a["operation"] == e["operation"]
                    && a["result"]["assignmentId"] == e["assignmentId"]
                    && a["result"]["observedTick"] == e["tick"]
                    && a["result"]["partId"] == "spare_part"
            })
            .map_or(&Value::Null, |a| &a["result"]);
        if e["taskId"] == ids[0] && a["role"] == "vehicle" {
            if e["kind"] == "part_loaded" {
                add("loaded", None)
            }
            if e["kind"] == "part_dropped" {
                add("dropped", None)
            }
            if !handed && e["kind"] == "part_delivered"
                || result["operation"] == "handoff"
                    && result["quantity"] == 1
                    && result["partLocation"] == "site"
            {
                add("handoff", Some(0))
            }
        } else if e["taskId"] == ids[1] && a["role"] == "robot" {
            if result["operation"] == "install" && result["consumed"] == 1
                || !installed && e["kind"] == "asset_repaired"
            {
                used += 1;
                add("installed", Some(1))
            }
            if result["operation"] == "self_test" && result["passed"] == true
                || e["kind"] == "asset_repaired" && e["selfTestPassed"] == true
            {
                add("self_test", Some(2))
            }
        } else if e["taskId"] == ids[2] && a["role"] == "drone" && e["kind"] == "asset_verified" {
            add("verified", Some(3))
        }
    }
    let ordered = required[0] > 0 && required.windows(2).all(|x| x[0] < x[1]);
    let status =
        if ordered && used == 1 && location == "consumed" && condition == "operational" && complete
        {
            "accepted"
        } else if required[3] > 0 || condition == "operational" {
            "incomplete_evidence"
        } else if required[2] > 0 && condition == "repaired" {
            "awaiting_verification"
        } else {
            "in_progress"
        };
    let mut v = json!({"version":1,"id":ORDERS[i],"equipmentId":OBJECTS[i],"partId":"spare_part","batchId":batch,"status":status,"consumedQuantity":used,"partLocation":location,"equipmentCondition":condition,"evidence":evidence});
    if !commands.is_empty() {
        v["commands"] = commands.into()
    }
    Some(v)
}
pub fn project(w: &Value, state: &mut Value) {
    const BATCH: &str = "batch-maintenance-parts-001";
    let location = s(&w["part"]["location"]);
    let condition = s(&w["asset"]["condition"]);
    match lanes(w) {
        1 => {
            if let Some(v) = project_order(w, 0, BATCH, condition, location) {
                state["maintenanceOrder"] = v
            }
            return;
        }
        2 => (),
        _ => return,
    }
    let events = array(&w["events"]);
    let restock = events.iter().find(|e| e["kind"] == "maintenance_restocked");
    let ready = events
        .iter()
        .find(|e| e["kind"] == "task_completed" && e["taskId"] == "confirm")
        .and_then(|e| e["tick"].as_i64());
    let owner = (0..2).find(|&i| {
        restock.is_none_or(|r| r["orderId"] == ORDERS[i])
            && entry(w, "tasks", &task_id(i, "deliver")).is_some_and(|t| {
                t["status"] == "done"
                    || t["operationState"]["last"] == "unload"
                    || w["part"]["reservedBy"] == t["id"]
            })
    });
    let vehicle = array(&w["agents"]).iter().any(|a| {
        a["role"] == "vehicle"
            && a["status"] == "idle"
            && a["disabled"] != true
            && n(&a["battery"]) > 5.
            && array(&a["capabilities"]).iter().any(|c| c == "deliver")
    });
    let mut orders = Vec::new();
    let mut used = 0;
    for (i, order) in ORDERS.iter().enumerate() {
        let id = task_id(i, "deliver");
        let Some(t) = entry(w, "tasks", &id) else {
            return;
        };
        let archived = restock.is_some_and(|r| r["orderId"] != *order);
        let batch = restock
            .filter(|_| !archived)
            .map_or(BATCH, |r| s(&r["batchId"]));
        let Some(mut v) = project_order(
            w,
            i,
            batch,
            if archived {
                "operational"
            } else if owner == Some(i) {
                condition
            } else {
                "fault"
            },
            if archived { "consumed" } else { location },
        ) else {
            return;
        };
        let dispatched = events
            .iter()
            .find(|e| e["kind"] == "task_assigned" && e["taskId"] == id)
            .and_then(|e| e["tick"].as_i64());
        let mut blocked = Vec::new();
        if ready.is_some() && t["status"] == "pending" {
            if !vehicle {
                blocked.push("vehicle");
                v["status"] = "awaiting_vehicle".into()
            }
            if owner.is_some_and(|x| x != i) {
                blocked.push("spare_part");
                v["status"] = "awaiting_stock".into()
            }
        }
        used += u(&v["consumedQuantity"]);
        extend(
            &mut v,
            json!({"verificationTaskId":task_id(i,"verify"),"priority":t["priority"].as_i64().unwrap_or(0),"readyTick":ready,"firstDispatchTick":dispatched,"waitTicks":ready.map(|r|dispatched.unwrap_or(u(&w["tick"]) as i64)-r),"blockedBy":blocked}),
        );
        orders.push(v)
    }
    let terminal = events
        .iter()
        .find(|e| e["kind"] == "run_failed" && e["tick"] == w["tick"]);
    let shortage = w["done"] == true
        && w["failed"] == true
        && location == "consumed"
        && used == 1
        && orders.iter().any(|v| v["status"] == "accepted")
        && terminal.is_some_and(|e| {
            e["reason"] == "part_unavailable"
                && (0..2).any(|i| {
                    e["taskId"] == task_id(i, "deliver") && orders[i]["status"] == "awaiting_stock"
                })
        });
    let mut out = json!({"version":1,"availableKits":u8::from(location!="consumed"&&owner.is_none()),"consumedQuantity":used,"kitOwnerOrderId":owner.map(|i|ORDERS[i]),"stockExhausted":shortage,"orders":orders});
    if let Some(e) = restock {
        out["replenishment"] = select(
            e,
            &["tick", "batchId", "orderId", "quantity", "stockoutSeq"],
        )
    }
    state["maintenanceContention"] = out;
}
pub fn restock(w: &mut Value) -> Api<()> {
    let mut state = json!({});
    project(w, &mut state);
    let c = &state["maintenanceContention"];
    let invalid = || conflict("maintenance_stockout_required");
    if c["stockExhausted"] != true || c.get("replenishment").is_some() {
        return Err(invalid());
    }
    let target = array(&c["orders"])
        .iter()
        .find(|e| e["status"] == "awaiting_stock")
        .ok_or_else(invalid)?;
    let shortage = array(&w["events"])
        .iter()
        .find(|e| {
            e["tick"] == w["tick"] && e["kind"] == "run_failed" && e["reason"] == "part_unavailable"
        })
        .ok_or_else(invalid)?;
    let event = json!({"seq":array(&w["events"]).len()+1,"tick":w["tick"],"kind":"maintenance_restocked","type":"info","message":"仓库补入一件维修备件","quantity":1,"batchId":"batch-maintenance-parts-002","orderId":target["id"],"stockoutSeq":shortage["seq"]});
    let pos = w["chargingStation"].clone();
    extend(
        &mut w["part"],
        json!({"location":"warehouse","position":pos,"carrierId":null,"reservedBy":null}),
    );
    w["asset"]["condition"] = "fault".into();
    w["done"] = false.into();
    w["failed"] = false.into();
    w["events"].as_array_mut().ok_or_else(invalid)?.push(event);
    Ok(())
}
