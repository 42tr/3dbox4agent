//! Explicit primitive work is tied to the accepted assignment. Interrupted
//! docking loses its proof of position. A real unload or installation survives
//! reassignment, so neither handoff nor self-test consumes the part twice.
use super::*;
use crate::{
    world_execution::{Execution, Status as AgentStatus},
    world_motion::Motion,
};
use serde_json::{json, Value};

pub const SAMPLE_CAPACITY: usize = 4;
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Operation {
    DockPickup,
    Load,
    DockDelivery,
    Unload,
    Handoff,
    Diagnose,
    Remove,
    Install,
    SelfTest,
    CollectSample,
    Restart,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OperationState {
    pub last: Operation,
    #[serde(skip_serializing_if = "Option::is_none")]
    position: Option<[f64; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    assignment_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    distance: Option<f64>,
}

impl Operation {
    pub(crate) fn parse(v: &Value) -> Option<Self> {
        serde_json::from_value(v.clone())
            .ok()
            .filter(|op| *op != Self::Restart)
    }
    fn behavior(self) -> Behavior {
        use Operation::*;
        match self {
            Diagnose | Remove | Install | SelfTest => Behavior::Repair,
            CollectSample => Behavior::Sample,
            _ => Behavior::Deliver,
        }
    }
    fn detail(self, t: &Task) -> (&'static str, u32) {
        use Operation::*;
        match self {
            DockPickup => ("取货对接", 1),
            Load => ("装货", 4),
            DockDelivery => ("卸货对接", 1),
            Unload => ("卸货", 4),
            Handoff => ("交接", 1),
            Diagnose => ("现场诊断", 2),
            Remove => ("拆卸故障部件", 3),
            Install => ("安装备件", 4),
            SelfTest => ("维修自检", 3),
            CollectSample => ("定点采样", t.duration),
            Restart => unreachable!("restart is stored state only"),
        }
    }
    fn terminal(self) -> bool {
        matches!(self, Self::Handoff | Self::SelfTest | Self::CollectSample)
    }
}
impl OperationState {
    fn record(op: Operation, t: &Task, a: &Motion) -> Self {
        let dock = matches!(op, Operation::DockPickup | Operation::DockDelivery);
        Self {
            last: op,
            position: dock.then_some([a.x, a.y]),
            assignment_id: if dock { t.assignment_id } else { None },
            distance: dock.then_some(a.distance),
        }
    }
    fn docked(&self, op: Operation, t: &Task, a: &Motion) -> bool {
        self.last == op
            && self.assignment_id == t.assignment_id
            && self
                .distance
                .is_some_and(|d| (d - a.distance).abs() <= 0.05)
            && self.position.is_some_and(|p| {
                crate::world_perceptions::sensor_distance(p[0] - a.x, p[1] - a.y) <= 0.05
            })
    }
}
fn can_sample(e: &Execution) -> bool {
    e.role == "rover"
        && e.mobility_kind() == "ground"
        && e.capabilities.iter().any(|c| c == "sample")
}
impl Task {
    pub(crate) fn reset_dock(&mut self) {
        if self.behavior == Behavior::Deliver && self.operation_state.is_some() && !self.unloaded()
        {
            self.operation_state = Some(OperationState {
                last: Operation::Restart,
                position: None,
                assignment_id: None,
                distance: None,
            });
        }
    }
    pub(crate) fn sample_full(&self, e: &Execution, events: &[Value]) -> bool {
        self.behavior == Behavior::Sample
            && can_sample(e)
            && events
                .iter()
                .filter(|ev| ev["kind"] == "sample_collected" && ev["agentId"] == e.id)
                .take(SAMPLE_CAPACITY)
                .count()
                == SAMPLE_CAPACITY
    }
    fn supports(&self, e: &Execution) -> bool {
        e.mobility_kind() == "ground"
            && (matches!(self.behavior, Behavior::Repair | Behavior::Deliver)
                || self.behavior == Behavior::Sample && can_sample(e))
    }
    fn next_operation(&self, a: &Motion, e: &Execution, resource: &Value) -> Option<Operation> {
        use Operation::*;
        if !self.supports(e)
            || self.status != Status::Active
            || self.assignee.as_deref() != Some(a.id.as_str())
        {
            return None;
        }
        let last = self.operation_state.as_ref().map(|s| s.last);
        let docked = |op| {
            self.operation_state
                .as_ref()
                .is_some_and(|s| s.docked(op, self, a))
        };
        Some(match self.behavior {
            Behavior::Sample => CollectSample,
            Behavior::Repair => match last {
                Some(Diagnose) => Remove,
                Some(Remove) => Install,
                Some(Install) => SelfTest,
                Some(SelfTest) => return None,
                _ => Diagnose,
            },
            Behavior::Deliver if self.unloaded() => Handoff,
            Behavior::Deliver
                if resource["part"]["location"] == "carried"
                    && resource["part"]["carrierId"] == a.id =>
            {
                if docked(DockDelivery) {
                    Unload
                } else {
                    DockDelivery
                }
            }
            Behavior::Deliver => {
                if docked(DockPickup) {
                    Load
                } else {
                    DockPickup
                }
            }
            _ => return None,
        })
    }
    pub(crate) fn operation_block(
        &self,
        op: Operation,
        a: &Motion,
        e: &Execution,
        resource: &Value,
        events: &[Value],
    ) -> Option<&'static str> {
        use Operation::*;
        if !self.supports(e) || op.behavior() != self.behavior {
            return Some("operation_not_supported");
        }
        if self.next_operation(a, e, resource) != Some(op) {
            return Some("operation_out_of_order");
        }
        if op == CollectSample {
            return self.sample_full(e, events).then_some("sample_slots_full");
        }
        let p = &resource["part"];
        if p["reservedBy"] != self.id {
            return Some("part_unavailable");
        }
        let available = match op {
            Handoff => p["location"] == "ground",
            DockDelivery | Unload => p["location"] == "carried" && p["carrierId"] == a.id,
            DockPickup | Load => p["location"] == "warehouse" || p["location"] == "ground",
            _ => {
                if resource["asset"]["diagnosis"] != "confirmed" {
                    return Some("anomaly_unconfirmed");
                }
                p["location"] == if op == SelfTest { "consumed" } else { "site" }
            }
        };
        (!available).then_some("part_unavailable")
    }
    pub(crate) fn description(
        &self,
        a: &Motion,
        e: &Execution,
        resource: &Value,
        events: &[Value],
        within: bool,
    ) -> Option<Value> {
        let op = self.next_operation(a, e, resource)?;
        let (label, ticks) = op.detail(self);
        let reason = self
            .operation_block(op, a, e, resource, events)
            .or((!within).then_some("out_of_reach"));
        Some(
            json!({"operation":op,"label":label,"durationTicks":ticks,"reason":reason,"completed":self.operation_state.as_ref().map(|s|s.last)}),
        )
    }
}

impl WorldTasks {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn advance_operation(
        &mut self,
        id: &str,
        now: u32,
        motion: &mut WorldMotion,
        env: &WorldEnvironment,
        resources: &mut WorldResources,
        actions: &mut WorldActions,
        control: &mut WorldControl,
        ledger: &mut WorldLedger,
    ) -> Result<bool> {
        let i = self.at(id)?;
        let task = &mut self.tasks[i];
        let Some((action, op, request)) = actions.active_operation(id) else {
            return Ok(false);
        };
        let actor = task.assignee.as_deref().ok_or_else(invalid)?;
        let (index, mut a, mut e, _) = motion.activation_components(actor)?;
        let (_, goal) = resources.work_owner(task, &a, &e, now)?;
        let cost = a.battery.min(e.work_energy_per_tick.unwrap_or(0.08));
        if !e.thermal_work(cost)? {
            motion.commit_stationary(index, a, e)?;
            return Ok(true);
        }
        let resource = resources.project()?;
        let reason = task
            .operation_block(op, &a, &e, &resource, ledger.entries()?)
            .or((!env.activation_reachable([a.x, a.y], goal, false)?).then_some("out_of_reach"));
        if let Some(reason) = reason {
            e.status = AgentStatus::Assigned;
            e.route.clear();
            e.work = 0;
            actions.fail_work(id, actor, now, reason)?;
            control.task_event(
                ledger,
                Self::action_event(actions, action, &e.name, "failed", Some(reason))?,
            )?;
            motion.commit_stationary(index, a, e)?;
            return Ok(true);
        }
        e.thermal_spend(cost)?;
        a.battery -= cost;
        let (label, duration) = op.detail(task);
        if a.battery <= 0.0 || actions.progress_operation(action)? < duration {
            motion.commit_stationary(index, a, e)?;
            return Ok(true);
        }
        let assignment = task.assignment_id.ok_or_else(invalid)?;
        let position = if op == Operation::CollectSample {
            task.target
        } else {
            [a.x, a.y]
        };
        let mut result = json!({"operation":op,"assignmentId":assignment,"position":position,"observedTick":now});
        use Operation::*;
        match op {
            CollectSample => {
                result["sampleId"] = id.into();
                control.task_event(ledger,json!({"message":format!("{} 已完成采样",e.name),"type":"success","kind":"sample_collected","agentId":actor,"taskId":id,"position":position}))?;
            }
            Load => {
                resources.work_command("load", task, &a, now)?;
                task.phase = Some(Some(Phase::ToSite));
                control.task_event(ledger,json!({"message":format!("{} 已装载备件",e.name),"type":"info","kind":"part_loaded","agentId":actor,"taskId":id}))?;
            }
            Unload | Install | Handoff | SelfTest => {
                resources.apply_operation(op, task, &a, &e, now)?;
                if op == Handoff {
                    control.task_event(ledger,json!({"message":"备件已送至维修点","type":"success","kind":"part_delivered","agentId":actor,"taskId":id}))?;
                } else if op == SelfTest {
                    control.task_event(ledger,json!({"message":"备件已使用，设备完成维修","type":"success","kind":"asset_repaired","agentId":actor,"taskId":id}))?;
                }
            }
            _ => {}
        }
        if op != CollectSample {
            result["partId"] = "spare_part".into();
            if task.behavior == Behavior::Deliver {
                let r = resources.project()?;
                result["partLocation"] = r["part"]["location"].clone();
                result["partPosition"] = r["part"]["position"].clone();
                result["quantity"] = 1.into();
            } else {
                result["componentState"] = match op {
                    Diagnose => "diagnosed",
                    Remove => "removed",
                    Install => "installed",
                    SelfTest => "tested",
                    _ => return Err(invalid()),
                }
                .into();
                match op {
                    Diagnose => {
                        result["condition"] = resource["asset"]["condition"].clone();
                        result["diagnosis"] = resource["asset"]["diagnosis"].clone()
                    }
                    Install => result["consumed"] = 1.into(),
                    SelfTest => result["passed"] = true.into(),
                    _ => {}
                }
            }
        }
        task.operation_state = Some(OperationState::record(op, task, &a));
        control.task_event(ledger,json!({"message":format!("「{}」完成{}",task.name,label),"type":"success","kind":"task_operation_completed","requestId":request,"taskId":id,"agentId":actor,"assignmentId":assignment,"operation":op}))?;
        actions.complete_operation(action, now, result)?;
        control.task_event(
            ledger,
            Self::action_event(actions, action, &e.name, "completed", None)?,
        )?;
        e.route.clear();
        e.work = 0;
        if op.terminal() {
            resources.work_command("finish", task, &a, now)?;
            task.status = Status::Done;
            task.phase = Some(None);
            e.status = AgentStatus::Idle;
            control.task_event(ledger,json!({"message":format!("「{}」完成",task.name),"type":"success","kind":"task_completed","agentId":actor,"taskId":id}))?;
        } else {
            e.status = AgentStatus::Assigned
        }
        motion.commit_stationary(index, a, e)?;
        Ok(true)
    }
}
