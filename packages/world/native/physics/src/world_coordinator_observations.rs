//! Coordinator protocol view from actual bound stores. Inputs are identities and
//! clock only; no host snapshot, candidate list, report proof or route is accepted.
use super::*;
use crate::{
    world_actions::WorldActions, world_dispatch::WorldDispatch,
    world_environment::WorldEnvironment, world_motion::WorldMotion, world_peer::WorldPeer,
    world_perceptions::WorldPerceptions, world_reports::WorldReports,
    world_requests::WorldRequests, world_resources::WorldResources, world_tasks::WorldTasks,
};
use serde_json::json;
impl WorldControl {
    pub(super) fn coordinator_context(
        &self,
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
    ) -> Result<[u64; 11]> {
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
        if self.observation_binding != Some(base) {
            return Err(invalid());
        }
        let now = self.linked(ledger)?;
        let d = dispatch.coordinator_identity(
            now as f64,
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
        let actors = motion.lifecycle_agents()?;
        let all = tasks.observation_tasks()?;
        let catalog: Vec<_> = all.iter().map(|t| t.id.clone()).collect();
        let roster: Vec<_> = actors
            .iter()
            .map(|(_, a, e)| {
                (
                    a.id.clone(),
                    e.role.clone(),
                    e.capabilities.iter().any(|c| c == "inspect"),
                )
            })
            .collect();
        let r = requests.coordinator_catalog(
            now,
            &catalog,
            &roster,
            [self.checkpoint_id, self.ledger_id],
        )?;
        let mut binding = [0; 11];
        binding[..9].copy_from_slice(&base);
        binding[9] = d;
        binding[10] = r;
        Ok(binding)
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
        if self.observation_binding != Some(base) {
            return Err(invalid());
        }
        let now = self.linked(ledger)?;
        let mut next_dispatch = dispatch.clone();
        let mut next_requests = requests.clone();
        next_dispatch.bind_coordinator_reads(
            now as f64,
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
        let actors = motion.lifecycle_agents()?;
        let all = tasks.observation_tasks()?;
        let catalog: Vec<_> = all.iter().map(|t| t.id.clone()).collect();
        let roster: Vec<_> = actors
            .iter()
            .map(|(_, a, e)| {
                (
                    a.id.clone(),
                    e.role.clone(),
                    e.capabilities.iter().any(|c| c == "inspect"),
                )
            })
            .collect();
        next_requests.bind_coordinator_reads(
            now,
            &catalog,
            &roster,
            [self.checkpoint_id, self.ledger_id],
        )?;
        let binding = self.coordinator_context(
            motion,
            environment,
            tasks,
            actions,
            resources,
            peer,
            reports,
            perceptions,
            &next_dispatch,
            &next_requests,
            ledger,
        )?;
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
        let binding = self.coordinator_context(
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
        let now = self.linked(ledger)?;
        if self.coordinator_binding != Some(binding) || expected != now as f64 {
            return Err(invalid());
        }
        let actors = motion.lifecycle_agents()?;
        let mut roles = Vec::new();
        for (_, _, e) in &actors {
            if e.capabilities.iter().any(|c| c == "inspect") && !roles.contains(&e.role) {
                roles.push(e.role.clone())
            }
        }
        let mut report = reports.coordinator_reports(now, &roles)?;
        let statuses = report["statusReports"].as_array().ok_or_else(invalid)?;
        let ready = dispatch.coordinator_tasks(
            expected,
            motion,
            environment,
            tasks,
            resources,
            actions,
            peer,
            reports,
            self,
            ledger,
            statuses,
        )?;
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
