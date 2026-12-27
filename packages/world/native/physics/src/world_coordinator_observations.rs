//! Coordinator protocol view from actual bound stores. Inputs are identities and
//! clock only; no host snapshot, candidate list, report proof or route is accepted.
use super::{observations::ObservationContext, *};
use crate::{
    world_actions::WorldActions,
    world_dispatch::{DispatchEventContext, WorldDispatch},
    world_environment::WorldEnvironment,
    world_motion::WorldMotion,
    world_peer::WorldPeer,
    world_perceptions::WorldPerceptions,
    world_reports::WorldReports,
    world_requests::WorldRequests,
    world_resources::WorldResources,
    world_tasks::WorldTasks,
};
use serde_json::json;

pub(super) struct CoordinatorContext<'a> {
    pub binding: [u64; 11],
    observation: ObservationContext,
    dispatch: DispatchEventContext<'a>,
}

impl ObservationContext {
    fn with_coordinator(&self, dispatch: u64, requests: u64) -> [u64; 11] {
        let mut binding = [0; 11];
        binding[..9].copy_from_slice(&self.binding);
        binding[9] = dispatch;
        binding[10] = requests;
        binding
    }
}

impl WorldControl {
    pub(super) fn coordinator_context<'a>(
        &self,
        motion: &WorldMotion,
        environment: &WorldEnvironment,
        tasks: &'a WorldTasks,
        actions: &WorldActions,
        resources: &'a WorldResources,
        peer: &WorldPeer,
        reports: &WorldReports,
        perceptions: &WorldPerceptions,
        dispatch: &WorldDispatch,
        requests: &WorldRequests,
        ledger: &WorldLedger,
    ) -> Result<CoordinatorContext<'a>> {
        let base = self.observation_context(
            motion,
            environment,
            tasks,
            actions,
            resources,
            peer,
            reports,
            perceptions,
            ledger,
        )?;
        if self.observation_binding != Some(base.binding) {
            return Err(invalid());
        }
        let (d, context) = dispatch.coordinator_read(
            base.now as f64,
            motion,
            environment,
            tasks,
            resources,
            actions,
            peer,
            reports,
            self,
            ledger,
        )?;
        let r = requests.coordinator_catalog(
            base.now,
            &base.catalog,
            &base.roster,
            [self.checkpoint_id, self.ledger_id],
        )?;
        Ok(CoordinatorContext {
            binding: base.with_coordinator(d, r),
            observation: base,
            dispatch: context,
        })
    }
}
#[cfg_attr(not(feature = "node"), allow(dead_code))]
#[napi]
impl WorldControl {
    #[napi]
    pub fn bind_coordinator_observations(
        &mut self,
        motion: &WorldMotion,
        environment: &WorldEnvironment,
        tasks: &WorldTasks,
        actions: &WorldActions,
        resources: &WorldResources,
        peer: &WorldPeer,
        reports: &WorldReports,
        perceptions: &WorldPerceptions,
        dispatch: &mut WorldDispatch,
        requests: &mut WorldRequests,
        ledger: &WorldLedger,
    ) -> Result<()> {
        let base = self.observation_context(
            motion,
            environment,
            tasks,
            actions,
            resources,
            peer,
            reports,
            perceptions,
            ledger,
        )?;
        if self.observation_binding != Some(base.binding) {
            return Err(invalid());
        }
        let mut next_dispatch = dispatch.clone();
        let mut next_requests = requests.clone();
        let d = next_dispatch.bind_coordinator_reads(
            base.now as f64,
            motion,
            environment,
            tasks,
            resources,
            actions,
            peer,
            reports,
            self,
            ledger,
        )?;
        let r = next_requests.bind_coordinator_reads(
            base.now,
            &base.catalog,
            &base.roster,
            [self.checkpoint_id, self.ledger_id],
        )?;
        let binding = base.with_coordinator(d, r);
        if self.coordinator_binding.is_some_and(|old| old != binding) {
            return Err(invalid());
        }
        *dispatch = next_dispatch;
        *requests = next_requests;
        self.coordinator_binding = Some(binding);
        Ok(())
    }
    #[napi]
    pub fn coordinator_observations_bound(&self) -> Result<bool> {
        self.active()?;
        Ok(self.coordinator_binding.is_some())
    }
    #[napi]
    pub fn coordinator_observation(
        &self,
        expected: f64,
        motion: &WorldMotion,
        environment: &WorldEnvironment,
        tasks: &WorldTasks,
        actions: &WorldActions,
        resources: &WorldResources,
        peer: &WorldPeer,
        reports: &WorldReports,
        perceptions: &WorldPerceptions,
        dispatch: &WorldDispatch,
        requests: &WorldRequests,
        ledger: &WorldLedger,
    ) -> Result<String> {
        encode(&self.coordinator_view(
            expected,
            motion,
            environment,
            tasks,
            actions,
            resources,
            peer,
            reports,
            perceptions,
            dispatch,
            requests,
            ledger,
        )?)
    }
}
impl WorldControl {
    pub(crate) fn coordinator_view(
        &self,
        expected: f64,
        motion: &WorldMotion,
        environment: &WorldEnvironment,
        tasks: &WorldTasks,
        actions: &WorldActions,
        resources: &WorldResources,
        peer: &WorldPeer,
        reports: &WorldReports,
        perceptions: &WorldPerceptions,
        dispatch: &WorldDispatch,
        requests: &WorldRequests,
        ledger: &WorldLedger,
    ) -> Result<Value> {
        let context = self.coordinator_context(
            motion,
            environment,
            tasks,
            actions,
            resources,
            peer,
            reports,
            perceptions,
            dispatch,
            requests,
            ledger,
        )?;
        let now = context.observation.now;
        if self.coordinator_binding != Some(context.binding) || expected != now as f64 {
            return Err(invalid());
        }
        let mut roles = Vec::new();
        for (_, role, inspect) in context.observation.roster {
            if inspect && !roles.contains(&role) {
                roles.push(role)
            }
        }
        let mut report = reports.coordinator_reports(now, &roles)?;
        let statuses = report["statusReports"].as_array().ok_or_else(invalid)?;
        let ready =
            dispatch.coordinator_tasks(context.dispatch, now, environment, reports, statuses)?;
        let mode = self.dispatch_mode()?;
        let reported = mode == "networked_reported";
        let max_age = if reported {
            reporting_age(&report["reporting"])?
        } else {
            0
        };
        let all = tasks.observation_tasks()?;
        let mut active = Vec::new();
        for t in all
            .iter()
            .filter(|t| t.status == crate::world_tasks::Status::Active)
        {
            let mut row = json!({"id":t.id,"name":t.name,"assignee":t.assignee});
            if let Some(id) = t.assignment_id {
                row["assignmentId"] = id.into()
            }
            if reported {
                let matched = statuses.iter().find(|r| {
                    r["id"] == row["assignee"]
                        && r["activeAssignment"]["taskId"] == t.id
                        && r["activeAssignment"]["assignmentId"] == row["assignmentId"]
                });
                row["statusReport"] = if let Some(r) = matched {
                    let captured = r["capturedTick"].as_u64().ok_or_else(invalid)?;
                    let age = now - captured;
                    json!({"status":r["status"],"routeBlockedSince":r["routeBlockedSince"],"capturedTick":captured,"receivedTick":r["receivedTick"],"age":age,"fresh":age<=max_age})
                } else {
                    Value::Null
                };
            }
            active.push(row)
        }
        let mut request = requests.project()?;
        let mut out =
            json!({"version":1,"tick":now,"done":ledger.done()?,"failed":ledger.failed()?});
        out["tasks"] = Value::Array(ready);
        out["active"] = Value::Array(active);
        out["decisions"] = dispatch.external_decisions()?;
        for key in ["revocations", "proposals"] {
            out[key] = request
                .get_mut(key)
                .map(Value::take)
                .unwrap_or_else(|| json!([]))
        }
        for key in ["evidence", "sampleReports", "fixedSensorReports"] {
            out[key] = report[key].take()
        }
        out["knownTasks"] = Value::Array(
            all.iter()
                .map(|t| json!({"id":t.id,"name":t.name,"status":t.status}))
                .collect(),
        );
        if environment.world_size() != 100.0 {
            out["worldSize"] = json!(environment.world_size());
        }
        if reported {
            if report["reporting"].is_null() {
                return Err(invalid());
            }
            out["reporting"] = report["reporting"].take()
        }
        Ok(out)
    }
}
fn reporting_age(report: &Value) -> Result<u64> {
    report["maxAge"].as_u64().ok_or_else(invalid)
}
