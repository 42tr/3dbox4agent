//! Scoped device reads from bound native participants. No host snapshot, route,
//! visibility proof, report source or replacement observation is accepted.
use super::*;
use crate::{
    world_actions::WorldActions, world_environment::WorldEnvironment, world_motion::WorldMotion,
    world_peer::WorldPeer, world_perceptions::WorldPerceptions, world_reports::WorldReports,
    world_resources::WorldResources, world_tasks::WorldTasks,
};
use serde_json::json;

pub(super) struct ObservationContext {
    pub now: u64,
    pub binding: [u64; 9],
    pub catalog: Vec<String>,
    pub roster: Vec<(String, String, bool)>,
}

impl WorldControl {
    pub(super) fn observation_context(
        &self,
        motion: &WorldMotion,
        environment: &WorldEnvironment,
        tasks: &WorldTasks,
        actions: &WorldActions,
        resources: &WorldResources,
        peer: &WorldPeer,
        reports: &WorldReports,
        perceptions: &WorldPerceptions,
        ledger: &WorldLedger,
    ) -> Result<ObservationContext> {
        self.validate_commit(ledger)?;
        let now = self.linked(ledger)?;
        let actors = motion.lifecycle_agents()?;
        let ids: Vec<_> = actors.iter().map(|(_, a, _)| a.id.clone()).collect();
        let all = tasks.observation_tasks()?;
        let catalog: Vec<_> = all.iter().map(|t| t.id.clone()).collect();
        let (c, l, _, _) = self.proposal_context(now as u32, &ids, &catalog, ledger)?;
        let e = environment.dispatch_context(now, &actors)?;
        let (t, _) = tasks.revocation_context("", &actors, &catalog)?;
        let (a, _) = actions.ending_context(now as u32, &ids)?;
        let roster = WorldMotion::roster(&actors);
        let (r, site) = resources.proposal_catalog(now, all, &roster)?;
        let (p, config) = peer.report_context(now, &ids, self.state.seed)?;
        let report = reports.dispatch_context(
            now,
            &actors,
            site,
            self.state.seed,
            &config["config"],
            ledger,
        )?;
        let perception = perceptions.proposal_catalog(now as u32, all, &roster)?;
        let m = motion.environment_identity([e, r, t, a, c, l])?;
        tasks.environment_binding([m, e, r, a, c, l])?;
        actions.collision_identity([m, e, r, t, c, l])?;
        Ok(ObservationContext {
            now,
            binding: [m, e, t, a, r, p, report, perception, l],
            catalog,
            roster,
        })
    }
}
#[cfg_attr(not(feature = "node"), allow(dead_code))]
#[napi]
impl WorldControl {
    #[napi]
    pub fn bind_agent_observations(
        &mut self,
        motion: &WorldMotion,
        environment: &WorldEnvironment,
        tasks: &WorldTasks,
        actions: &WorldActions,
        resources: &WorldResources,
        peer: &WorldPeer,
        reports: &WorldReports,
        perceptions: &WorldPerceptions,
        ledger: &WorldLedger,
    ) -> Result<()> {
        let ObservationContext { binding, .. } = self.observation_context(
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
        if self.observation_binding.is_some_and(|old| old != binding) {
            return Err(invalid());
        }
        self.observation_binding = Some(binding);
        Ok(())
    }
    #[napi]
    pub fn agent_observations_bound(&self) -> Result<bool> {
        self.active()?;
        Ok(self.observation_binding.is_some())
    }
    #[napi]
    pub fn agent_observation(
        &self,
        agent_id: String,
        expected: f64,
        motion: &WorldMotion,
        environment: &WorldEnvironment,
        tasks: &WorldTasks,
        actions: &WorldActions,
        resources: &WorldResources,
        peer: &WorldPeer,
        reports: &WorldReports,
        perceptions: &WorldPerceptions,
        ledger: &WorldLedger,
    ) -> Result<String> {
        encode(&self.agent_view(
            &agent_id,
            expected,
            motion,
            environment,
            tasks,
            actions,
            resources,
            peer,
            reports,
            perceptions,
            ledger,
        )?)
    }
}
impl WorldControl {
    pub(crate) fn agent_view(
        &self,
        agent_id: &str,
        expected: f64,
        motion: &WorldMotion,
        environment: &WorldEnvironment,
        tasks: &WorldTasks,
        actions: &WorldActions,
        resources: &WorldResources,
        peer: &WorldPeer,
        reports: &WorldReports,
        perceptions: &WorldPerceptions,
        ledger: &WorldLedger,
    ) -> Result<Value> {
        let ObservationContext { now, binding, .. } = self.observation_context(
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
        if self.observation_binding != Some(binding) || expected != now as f64 {
            return Err(invalid());
        }
        let Some((agent, execution)) = motion.observed_agent(agent_id)? else {
            return Ok(Value::Null);
        };
        let communication = peer.observation(agent_id, now)?;
        let mut self_view = json!({
            "id":agent.id, "role":execution.role, "x":agent.x, "y":agent.y,
            "battery":agent.battery, "status":execution.status,
            "sensorRange":execution.sensor_range.unwrap_or(environment.sensor_range()?),
            "communicationRange":execution.communication_range.unwrap_or(communication.range),
            "communicationBytesPerTick":execution.communication_bytes_per_tick.map(u64::from).or(communication.bytes_per_tick),
            "moveEnergyPerUnit":execution.move_energy_per_unit.unwrap_or(0.045),
            "workEnergyPerTick":execution.work_energy_per_tick.unwrap_or(0.08),
            "capabilities":execution.capabilities, "routeBlockedSince":execution.route_blocked_since(),
            "returnEnergyEstimate":if self.direction_only(){None}else{environment.observed_return_energy(&agent.id,[agent.x,agent.y],execution.move_energy_per_unit.unwrap_or(0.045),execution.speed,execution.operating_energy_per_tick)?},
            "communicationInterrupted":communication.interrupted
        });
        #[cfg(feature = "native")]
        if let Some(z) = execution.flight_z {
            self_view["z"] = z.into();
            self_view["flightState"] = if execution.landed == Some(true) {
                "landed"
            } else if environment
                .flight_map()
                .valid(execution.pose(agent, environment))
            {
                "airborne"
            } else {
                "low_altitude"
            }
            .into();
        }
        if let Some(rate) = execution.operating_energy_per_tick {
            self_view["operatingEnergyPerTick"] = json!(rate);
            self_view["operatingState"] = json!(execution.operating_state)
        }
        if let Some(p) = &execution.rescue {
            self_view["rescue"] = json!(p)
        }
        if execution.recoverable_fault == Some(true) {
            self_view["recoverableFault"] = true.into();
            self_view["faultGeneration"] = json!(execution.fault_generation.ok_or_else(invalid)?)
        }
        if execution.deployable_relay == Some(true) {
            self_view["deployableRelay"] = true.into();
            self_view["relayState"] = json!(execution.relay_state.as_ref().ok_or_else(invalid)?)
        }
        if let (Some(p), Some(s)) = (&execution.thermal, &execution.thermal_state) {
            self_view["thermal"] = p.observation(s)?
        }
        if let Some(v) = resources.observed_materials(&agent.id)? {
            self_view["materialReservations"] = v
        }
        if let Some(h) = environment.heightfield()? {
            let surface = h.surface(agent.x, agent.y);
            self_view["elevation"] = json!(surface[0]);
            self_view["slopeDegrees"] = json!(surface[3])
        }
        if let Some(mobility) = &execution.mobility {
            self_view["mobility"] = mobility.clone().into()
        }
        if let Some(line) = communication.line_of_sight {
            self_view["communicationLineOfSight"] = line.into()
        }
        let all = tasks.observation_tasks()?;
        let primitive = matches!(self.state.execution_mode, Some(Execution::Primitive));
        let air = execution
            .mobility
            .as_deref()
            .map_or(execution.role == "drone", |m| m == "air");
        let mut assigned = Vec::new();
        for task in all
            .iter()
            .filter(|task| task.assignee.as_deref() == Some(agent_id))
        {
            let mut row =
                json!({"id":task.id,"name":task.name,"target":task.target,"status":task.status});
            if primitive && task.status == crate::world_tasks::Status::Active {
                let resource = resources.project()?;
                let waypoint = if task.behavior == crate::world_tasks::Behavior::Deliver
                    && matches!(
                        task.phase.flatten(),
                        Some(
                            crate::world_tasks::Phase::ToPickup
                                | crate::world_tasks::Phase::Loading
                        )
                    ) {
                    resource["part"]["position"].clone()
                } else {
                    json!(task.target)
                };
                let within = if waypoint.is_null() {
                    false
                } else {
                    let goal: [f64; 2] =
                        serde_json::from_value(waypoint.clone()).map_err(|_| invalid())?;
                    let within = environment.activation_reachable([agent.x, agent.y], goal, air)?;
                    if let Some(p) =
                        environment.observed_approach(&agent.id, [agent.x, agent.y], goal)?
                    {
                        row["approachPoint"] = json!(p)
                    }
                    within
                };
                #[cfg(feature = "native")]
                let within = within
                    && (!air
                        || execution.landed != Some(true)
                            && environment
                                .flight_map()
                                .valid(execution.pose(agent, environment)));
                #[cfg(feature = "native")]
                if let Some(detail) =
                    task.description(agent, execution, &resource, ledger.entries()?, within)
                {
                    row["workOperation"] = detail
                }
                row["behavior"] = json!(task.behavior);
                row["phase"] = json!(task.phase);
                row["waypoint"] = waypoint;
                row["withinReach"] = within.into();
            }
            assigned.push(row);
        }
        let mode = match self.state.execution_mode.unwrap_or(Execution::Auto) {
            Execution::Auto => "auto",
            Execution::Agent => "agent",
            Execution::Primitive => "primitive",
        };
        let mut observation =
            json!({"version":2,"tick":now,"done":ledger.done()?,"executionMode":mode});
        if self.direction_only() {
            observation["directionOnly"] = true.into();
            #[cfg(feature = "native")]
            if all.len() > 1 {
                // The original hedge paths have a 12 m pitch. Probe only straight
                // segments inside the rover's sensor range, without choosing a turn.
                let mut moves = Vec::new();
                let range = execution
                    .sensor_range
                    .unwrap_or(environment.sensor_range()?);
                let pose = execution.pose(&agent, environment);
                for (bearing, dx, dy) in [(0, 0., -1.), (90, 1., 0.), (180, 0., 1.), (270, -1., 0.)]
                {
                    for distance in [12., 24.] {
                        if distance > range {
                            break;
                        }
                        let end = [agent.x + dx * distance, agent.y + dy * distance];
                        let clear = environment.straight(pose, "ground", end)?;
                        if clear != end {
                            break;
                        }
                        moves.push(json!({"bearingDeg":bearing, "distanceM":distance}));
                        // Keep every visible side passage a decision for the controller.
                        if distance == 12. && range >= 24. {
                            let mut mid = pose;
                            mid.x = end[0];
                            mid.y = end[1];
                            let left = [mid.x + 12. * dy, mid.y - 12. * dx];
                            let right = [mid.x - 12. * dy, mid.y + 12. * dx];
                            if environment.straight(mid, "ground", left)? == left
                                || environment.straight(mid, "ground", right)? == right
                            {
                                break;
                            }
                        }
                    }
                }
                observation["moves"] = json!(moves);
            }
        }
        observation["self"] = self_view;
        let mut perception = perceptions.observation(agent_id, now)?;
        for key in ["nearby", "visibleTargets"] {
            observation[key] = perception[key].take()
        }
        observation["assignedTasks"] = Value::Array(assigned);
        observation["memory"] = perception["memory"].take();
        observation["inbox"] = communication.inbox;
        observation["actions"] = actions.observed_actions(agent_id)?;
        observation["evidenceReports"] = reports.observed_evidence(agent_id)?;
        #[cfg(feature = "native")]
        if primitive {
            observation["taskOperationsAvailable"] = true.into()
        }
        if environment.world_size() != 100.0 {
            observation["worldSize"] = json!(environment.world_size());
        }
        if all
            .iter()
            .any(|t| t.behavior == crate::world_tasks::Behavior::Sample)
        {
            observation["sampleReports"] = reports.observed_samples(agent_id)?;
            observation["samples"] = Value::Array(
                ledger.entries()?.iter()
                    .filter(|e| e["kind"] == "sample_collected" && e["agentId"].as_str() == Some(agent_id))
                    .map(|e| json!({"taskId": e["taskId"], "position": e["position"], "collectedTick": e["tick"]}))
                    .collect(),
            );
        }
        Ok(observation)
    }
}
