//! Project observations onto the typed API. Keep unknown fields and explicit
//! nulls in each message's JSON extension, including fields nested in lists.
use super::wire::*;
use crate::common::encode;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use tonic::Status;

type Result<T> = std::result::Result<T, Status>;
fn invalid() -> Status {
    Status::internal("invalid_world_observation")
}
struct View(Map<String, Value>);
impl View {
    fn new(v: Value) -> Result<Self> {
        match v {
            Value::Object(obj) => Ok(Self(obj)),
            _ => Err(invalid()),
        }
    }
    fn take(&mut self, key: &str) -> Option<Value> {
        let v = self.0.get(key)?;
        if v.is_null() || v.as_str().is_some_and(crate::unicode::escaped) {
            return None;
        }
        self.0.swap_remove(key)
    }
    fn get<T: DeserializeOwned + Default>(&mut self, key: &str) -> Result<T> {
        match self.take(key) {
            Some(v) => serde_json::from_value(v).map_err(|_| invalid()),
            None => Ok(T::default()),
        }
    }
    fn items<T>(&mut self, key: &str, convert: fn(Value) -> Result<T>) -> Result<Vec<T>> {
        self.get::<Vec<Value>>(key)?
            .into_iter()
            .map(convert)
            .collect()
    }
    fn point(&mut self, key: &str) -> Result<Option<Point>> {
        let Some(v) = self.take(key) else {
            return Ok(None);
        };
        let (x, y) = if v.is_array() {
            (&v[0], &v[1])
        } else {
            (&v["x"], &v["y"])
        };
        Ok(Some(Point {
            x: x.as_f64().ok_or_else(invalid)?,
            y: y.as_f64().ok_or_else(invalid)?,
        }))
    }
    fn extra(self) -> Vec<u8> {
        if self.0.is_empty() {
            vec![]
        } else {
            encode(&self.0)
        }
    }
}
fn own(v: Value) -> Result<AgentSelf> {
    let mut a = View::new(v)?;
    Ok(AgentSelf {
        id: a.get("id")?,
        role: a.get("role")?,
        x: a.get("x")?,
        y: a.get("y")?,
        battery: a.get("battery")?,
        status: a.get("status")?,
        sensor_range: a.get("sensorRange")?,
        communication_range: a.get("communicationRange")?,
        move_energy_per_unit: a.get("moveEnergyPerUnit")?,
        work_energy_per_tick: a.get("workEnergyPerTick")?,
        capabilities: a.get("capabilities")?,
        communication_interrupted: a.get("communicationInterrupted")?,
        mobility: a.get("mobility")?,
        communication_line_of_sight: a.get("communicationLineOfSight")?,
        communication_bytes_per_tick: a.get("communicationBytesPerTick")?,
        route_blocked_since: a.get("routeBlockedSince")?,
        return_energy_estimate: a.get("returnEnergyEstimate")?,
        extra_json_utf8: a.extra(),
    })
}
fn seen(v: Value) -> Result<SeenItem> {
    let mut a = View::new(v)?;
    Ok(SeenItem {
        kind: a.get("kind")?,
        id: a.get("id")?,
        x: a.get("x")?,
        y: a.get("y")?,
        observed_tick: a.get("observedTick")?,
        role: a.get("role")?,
        status: a.get("status")?,
        source: a.get("source")?,
        current: a.get("current")?,
        age: a.get("age")?,
        extra_json_utf8: a.extra(),
    })
}
fn assigned(v: Value) -> Result<AssignedTask> {
    let mut a = View::new(v)?;
    Ok(AssignedTask {
        id: a.get("id")?,
        name: a.get("name")?,
        target: a.point("target")?,
        status: a.get("status")?,
        behavior: a.get("behavior")?,
        phase: a.get("phase")?,
        waypoint: a.point("waypoint")?,
        within_reach: a.get("withinReach")?,
        extra_json_utf8: a.extra(),
    })
}
fn action(v: Value) -> Result<ObservedAction> {
    let mut a = View::new(v)?;
    Ok(ObservedAction {
        agent_id: a.get("agentId")?,
        request_id: a.get("requestId")?,
        r#type: a.get("type")?,
        status: a.get("status")?,
        target_tick: a.get("targetTick")?,
        expires_tick: a.get("expiresTick")?,
        submitted_tick: a.get("submittedTick")?,
        updated_tick: a.get("updatedTick")?,
        task_id: a.get("taskId")?,
        reason: a.get("reason")?,
        target: a.point("target")?,
        extra_json_utf8: a.extra(),
    })
}
fn message(v: Value) -> Result<PeerMessage> {
    let mut a = View::new(v)?;
    Ok(PeerMessage {
        id: a.get("id")?,
        from: a.get("from")?,
        to: a.get("to")?,
        text: a.get("text")?,
        sent_tick: a.get("sentTick")?,
        received_tick: a.get("receivedTick")?,
        extra_json_utf8: a.extra(),
    })
}
pub fn agent(v: Value) -> Result<AgentObservation> {
    let mut a = View::new(v)?;
    Ok(AgentObservation {
        version: a.get("version")?,
        tick: a.get("tick")?,
        done: a.get("done")?,
        execution_mode: a.get("executionMode")?,
        self_: a.take("self").map(own).transpose()?,
        nearby: a.items("nearby", seen)?,
        visible_targets: a.items("visibleTargets", seen)?,
        assigned_tasks: a.items("assignedTasks", assigned)?,
        memory: a.items("memory", seen)?,
        actions: a.items("actions", action)?,
        inbox: a.items("inbox", message)?,
        extra_json_utf8: a.extra(),
    })
}
fn candidate(v: Value) -> Result<Candidate> {
    let mut a = View::new(v)?;
    Ok(Candidate {
        id: a.get("id")?,
        x: a.get("x")?,
        y: a.get("y")?,
        battery: a.get("battery")?,
        speed: a.get("speed")?,
        extra_json_utf8: a.extra(),
    })
}
fn ready(v: Value) -> Result<ReadyTask> {
    let mut a = View::new(v)?;
    Ok(ReadyTask {
        id: a.get("id")?,
        capability: a.get("capability")?,
        target: a.point("target")?,
        name: a.get("name")?,
        behavior: a.get("behavior")?,
        duration: a.get("duration")?,
        priority: a.get("priority")?,
        deadline: a.get("deadline")?,
        candidates: a.items("candidates", candidate)?,
        extra_json_utf8: a.extra(),
    })
}
fn active(v: Value) -> Result<ActiveTask> {
    let mut a = View::new(v)?;
    Ok(ActiveTask {
        id: a.get("id")?,
        name: a.get("name")?,
        assignee: a.get("assignee")?,
        assignment_id: a.get("assignmentId")?,
        extra_json_utf8: a.extra(),
    })
}
pub fn coordinator(v: Value) -> Result<CoordinatorObservation> {
    let mut a = View::new(v)?;
    Ok(CoordinatorObservation {
        version: a.get("version")?,
        tick: a.get("tick")?,
        done: a.get("done")?,
        failed: a.get("failed")?,
        tasks: a.items("tasks", ready)?,
        active: a.items("active", active)?,
        world_revision: a.get("worldRevision")?,
        coordinator_id: a.get("coordinatorId")?,
        extra_json_utf8: a.extra(),
    })
}
