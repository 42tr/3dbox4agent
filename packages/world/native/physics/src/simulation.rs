//! In-process owner for the simulation. Only creation and trusted journal
//! restoration accept initial data. A tick uses the typed components directly.
use crate::{
    error::{Error, Result},
    world_actions::WorldActions,
    world_control::WorldControl,
    world_dispatch::WorldDispatch,
    world_environment::WorldEnvironment,
    world_initialization::{initialize_world, initialize_world_ray},
    world_ledger::WorldLedger,
    world_motion::WorldMotion,
    world_peer::WorldPeer,
    world_perceptions::WorldPerceptions,
    world_reports::WorldReports,
    world_requests::WorldRequests,
    world_resources::WorldResources,
    world_tasks::WorldTasks,
    PhysicsWorld,
};
use serde_json::{json, Value};

const POSITION: &[&str] = &["x", "y", "battery", "initialBattery", "distance"];
const CONTROL: &[&str] = &[
    "version",
    "sceneId",
    "seed",
    "policy",
    "physicsMode",
    "executionMode",
    "sensorModel",
    "peerMessageMetricsVersion",
    "boundaryMonitoringVersion",
    "footprintMonitoringVersion",
    "riskMonitoringVersion",
    "recoveryEventsVersion",
    "terrainRouteAssessmentsVersion",
    "dispatchMode",
    "faults",
    "replans",
    "collisionContacts",
    "chargeRecovery",
];
const ENVIRONMENT: &[&str] = &[
    "worldSize",
    "surfaceDomain",
    "obstacles",
    "riskZones",
    "terrain",
    "heightfield",
    "navigation",
    "riskNavigation",
    "chargingStation",
    "sensorRange",
    "roadblocks",
    "terrainEffects",
];
const PEER: &[&str] = &[
    "config",
    "nextId",
    "queue",
    "inboxes",
    "sentTick",
    "sentBy",
    "outages",
    "messageRequests",
];
const TASK: &[&str] = &[
    "id",
    "behavior",
    "role",
    "capability",
    "target",
    "status",
    "assignee",
    "assignmentId",
    "buildSite",
    "materialCost",
];
const SURVEY: &[&str] = &[
    "id",
    "behavior",
    "name",
    "role",
    "capability",
    "target",
    "duration",
    "dependsOn",
    "priority",
    "deadline",
];
const BLOCK: &[&str] = &["x", "y", "w", "h", "height"];

fn invalid() -> Error {
    Error::from_reason("invalid simulation state")
}
fn decode(s: String) -> Result<Value> {
    serde_json::from_str(&s).map_err(|_| invalid())
}
fn pick(source: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .filter_map(|&k| source.get(k).map(|v| (k.into(), v.clone())))
            .collect(),
    )
}
fn merge(target: &mut Value, source: Value) -> Result<()> {
    let Value::Object(fields) = source else {
        return Err(invalid());
    };
    target.as_object_mut().ok_or_else(invalid)?.extend(fields);
    Ok(())
}
fn arr(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn air(a: &Value) -> bool {
    a["mobility"] == "air" || (a.get("mobility").is_none() && a["role"] == "drone")
}

fn proposal_proof(w: &Value, p: &Value) -> Value {
    if let Some(id) = p.get("evidenceId") {
        if let Some(r) = arr(&w["evidenceReports"]).iter().find(|r| r["id"] == *id) {
            return json!({"kind":"scan","id":id,"status":r["status"],"receivedTick":r["appliedTick"],"observedTick":r["result"]["observedTick"],"position":r["result"]["position"],"result":r["result"]["kind"],"role":r["role"],"canSurvey":r["canSurvey"]});
        }
    } else if let Some(id) = p.get("sensorEvidenceId") {
        if let Some(r) = arr(&w["events"]).iter().find(|r| {
            r["kind"] == "fixed_sensor_delivered"
                && r["reportId"] == *id
                && r["observedTick"].is_u64()
        }) {
            return json!({"kind":"fixed","id":id,"status":"delivered","receivedTick":r["tick"],"observedTick":r["observedTick"],"position":r["position"],"result":r["result"],"role":null,"canSurvey":null});
        }
    } else if let Some(id) = p.get("sampleReportId") {
        if let Some(r) = arr(&w["sampleReports"]).iter().find(|r| r["id"] == *id) {
            return json!({"kind":"sample","id":id,"status":r["status"],"receivedTick":r["appliedTick"],"observedTick":r["collectedTick"],"position":r["position"],"result":null,"role":null,"canSurvey":null});
        }
    }
    Value::Null
}

fn bind_requests(w: &Value) -> Result<WorldRequests> {
    let agents:Vec<_>=arr(&w["agents"]).iter().map(|a|json!({"id":a["id"],"role":a["role"],"canSurvey":arr(&a["capabilities"]).iter().any(|v|v=="inspect")})).collect();
    let proposals = arr(&w["proposals"]);
    let tasks: Vec<_> = arr(&w["tasks"])
        .iter()
        .map(|t| {
            let survey = proposals
                .iter()
                .any(|p| p["status"] == "accepted" && p["task"]["id"] == t["id"])
                .then(|| pick(t, SURVEY));
            json!({"id":t["id"],"survey":survey})
        })
        .collect();
    let proofs: Vec<_> = proposals.iter().map(|p| proposal_proof(w, p)).collect();
    let events: Vec<_> = arr(&w["revocations"])
        .iter()
        .map(|r| {
            arr(&w["events"])
                .iter()
                .rev()
                .find(|e| {
                    matches!(
                        e["kind"].as_str(),
                        Some("task_revoked" | "revocation_rejected")
                    ) && e["requestId"] == r["requestId"]
                })
                .map(|e| {
                    let mut row = pick(e, &["kind", "tick", "requestId", "taskId", "agentId"]);
                    for key in ["assignmentId", "reason", "coordinatorId"] {
                        row[key] = e[key].clone()
                    }
                    row
                })
        })
        .collect();
    WorldRequests::new(json!({"tick":w["tick"],"decisionMaxAge":w["communication"]["config"]["decisionMaxAge"],"agents":agents,"tasks":tasks,"state":pick(w,&["proposals","revocations"]),"proposalProofs":proofs,"revocationEvents":events}).to_string())
}

#[derive(Clone)]
pub struct Simulation {
    control: WorldControl,
    motion: WorldMotion,
    environment: WorldEnvironment,
    tasks: WorldTasks,
    actions: WorldActions,
    resources: WorldResources,
    peer: WorldPeer,
    reports: WorldReports,
    perceptions: WorldPerceptions,
    dispatch: WorldDispatch,
    requests: WorldRequests,
    ledger: WorldLedger,
    physics: Option<PhysicsWorld>,
    ray: bool,
    extra: Value,
}

impl Simulation {
    pub fn create(scene: &Value, config: &Value) -> Result<Self> {
        let mut input = pick(config, &["seed", "policy"]);
        input["options"] = pick(config, &["dispatchMode", "physicsMode", "executionMode"]);
        input["scene"] = scene.clone();
        let input = input.to_string();
        let mut w = decode(initialize_world(input.clone())?)?;
        let physics = (w["physicsMode"] == "rapier")
            .then(|| PhysicsWorld::new(w.to_string()))
            .transpose()?;
        if config["sensorMode"] == "rapier" {
            let ray = decode(initialize_world_ray(
                input,
                physics.as_ref().ok_or_else(invalid)?,
            )?)?;
            w["sensorModel"] = ray["sensorModel"].clone();
            w["perceptions"] = ray["perceptions"].clone();
        }
        Self::bind(&w, physics)
    }

    /// For authenticated, digest-checked forks. Live callers cannot replace state.
    pub fn restore(w: &Value) -> Result<Self> {
        let physics = (w["physicsMode"] == "rapier")
            .then(|| PhysicsWorld::new(w.to_string()))
            .transpose()?;
        Self::bind(w, physics)
    }

    fn bind(w: &Value, physics: Option<PhysicsWorld>) -> Result<Self> {
        let tick = &w["tick"];
        let seed = &w["seed"];
        let size = w["worldSize"].as_f64().unwrap_or(100.);
        let agents = w["agents"].as_array().ok_or_else(invalid)?;
        let tasks = w["tasks"].as_array().ok_or_else(invalid)?;
        let ids: Vec<_> = agents.iter().map(|a| &a["id"]).collect();
        let task_ids: Vec<_> = tasks.iter().map(|t| &t["id"]).collect();
        let catalog: Vec<_> = agents
            .iter()
            .map(|a| pick(a, &["id", "role", "capabilities"]))
            .collect();
        let ledger = WorldLedger::new(pick(w, &["tick", "done", "failed", "events"]).to_string())?;
        let mut control = WorldControl::new(
            json!({"state":pick(w,CONTROL),"agents":ids,"tasks":task_ids}).to_string(),
            &ledger,
        )?;
        let roster: Vec<_> = agents
            .iter()
            .map(|a| json!({"id":a["id"],"air":air(a),"water":a["mobility"]=="water"}))
            .collect();
        let last = arr(&w["events"])
            .iter()
            .filter(|e| e["kind"] == "roadblock_started")
            .filter_map(|e| {
                e["id"]
                    .as_str()?
                    .strip_prefix("roadblock-")?
                    .parse::<u64>()
                    .ok()
            })
            .max()
            .unwrap_or_default();
        let environment=WorldEnvironment::new(json!({"state":pick(w,ENVIRONMENT),"tick":tick,"agents":roster,"lastRoadblockEvent":last}).to_string())?;
        let positions: Vec<_> = agents
            .iter()
            .map(|a| {
                let mut p = pick(a, POSITION);
                p["id"] = a["id"].clone();
                p
            })
            .collect();
        let mut motion =
            WorldMotion::new(json!({"worldSize":size,"agents":positions}).to_string())?;
        let mut execution = agents.clone();
        for row in &mut execution {
            row.as_object_mut()
                .ok_or_else(invalid)?
                .retain(|k, _| !POSITION.contains(&k.as_str()));
        }
        motion.bind_execution(json!({"tick":tick,"agents":execution}).to_string())?;
        let actions = WorldActions::new(
            json!({"tick":tick,"worldSize":size,"agents":ids,"actions":w["actions"]}).to_string(),
        )?;
        let com = &w["communication"];
        let c = &com["config"];
        let peer_roster: Vec<_> = agents
            .iter()
            .map(|a| {
                pick(
                    a,
                    &[
                        "id",
                        "deployableRelay",
                        "communicationRange",
                        "communicationBytesPerTick",
                    ],
                )
            })
            .collect();
        let peer = WorldPeer::new(
            json!({"tick":tick,"seed":seed,"agents":peer_roster,"peer":pick(com,PEER)}).to_string(),
        )?;
        let mut state = pick(
            w,
            &[
                "fixedSensors",
                "fixedSensorState",
                "evidenceReports",
                "sampleReports",
            ],
        );
        if let Some(value) = com.get("reporting") {
            state["reporting"] = value.clone()
        }
        let reports=WorldReports::new(json!({"tick":tick,"seed":seed,"agents":catalog,"config":pick(c,&["delay","ttl","lossRate","statusInterval","statusMaxAge"]),"site":w["part"]["site"],"state":state}).to_string())?;
        let mut state = pick(com, &["dispatchQueue", "dispatchAvoid", "nextDispatchId"]);
        state["decisions"] = w["decisions"].clone();
        let mut dispatch=WorldDispatch::new(json!({"tick":tick,"seed":seed,"agents":ids,"tasks":task_ids,"config":pick(c,&["delay","ttl","lossRate","decisionMaxAge"]),"state":state}).to_string())?;
        let resource_tasks: Vec<_> = tasks.iter().map(|t| pick(t, TASK)).collect();
        let mut input = json!({"tick":tick,"agents":catalog,"warehouse":w["chargingStation"],"tasks":resource_tasks,"state":pick(w,&["asset","part","construction","materials"])});
        if w["sceneId"] == "industrial-park-contention-v1" {
            input["sceneId"] = w["sceneId"].clone()
        }
        let resources = WorldResources::new(input.to_string())?;
        let ray = w["sensorModel"] == "rapier-ray-v1";
        let targets: Vec<_> = tasks.iter().map(|t| pick(t, &["id", "target"])).collect();
        let obstacles: Vec<_> = arr(&w["obstacles"])
            .iter()
            .map(|o| pick(o, BLOCK))
            .collect();
        let specs:Vec<_>=agents.iter().map(|a|json!({"id":a["id"],"role":a["role"],"height":if air(a){16.0}else{1.5},"range":a.get("sensorRange").unwrap_or(&w["sensorRange"])})).collect();
        let mut input = json!({"tick":tick,"worldSize":size,"ray":ray,"agents":specs,"targets":targets,"obstacles":obstacles,"perceptions":w["perceptions"]});
        if let Some(height) = w.get("heightfield") {
            input["heightfield"] = height.clone()
        }
        let perceptions = WorldPerceptions::new(input.to_string())?;
        let mut requests = bind_requests(w)?;
        let mut task_input = json!({"tick":tick,"worldSize":size,"tasks":tasks,"agents":catalog});
        merge(&mut task_input, pick(w, &["taskFlow", "taskFlowState"]))?;
        let tasks = WorldTasks::new(task_input.to_string())?;
        control.bind_agent_observations(
            &motion,
            &environment,
            &tasks,
            &actions,
            &resources,
            &peer,
            &reports,
            &perceptions,
            &ledger,
        )?;
        control.bind_coordinator_observations(
            &motion,
            &environment,
            &tasks,
            &actions,
            &resources,
            &peer,
            &reports,
            &perceptions,
            &mut dispatch,
            &mut requests,
            &ledger,
        )?;
        macro_rules! bind_phase {
            ($plain:ident,$rapier:ident) => {
                if let Some(p) = &physics {
                    control.$rapier(
                        &motion,
                        &environment,
                        &tasks,
                        &actions,
                        &resources,
                        &peer,
                        &reports,
                        &perceptions,
                        &dispatch,
                        &requests,
                        &ledger,
                        p,
                    )?
                } else {
                    control.$plain(
                        &motion,
                        &environment,
                        &tasks,
                        &actions,
                        &resources,
                        &peer,
                        &reports,
                        &perceptions,
                        &dispatch,
                        &requests,
                        &ledger,
                    )?
                }
            };
        }
        bind_phase!(bind_working_tasks, bind_working_tasks_rapier);
        bind_phase!(bind_accepted_actions, bind_accepted_actions_rapier);
        bind_phase!(bind_world_step, bind_world_step_rapier);
        Ok(Self {
            control,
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
            physics,
            ray,
            extra: pick(w, &["geometryEdits", "equipmentCommands", "echelons", "taskFlow"]),
        })
    }

    pub fn tick(&self) -> u32 {
        self.ledger.tick().expect("live ledger")
    }
    pub fn done(&self) -> bool {
        self.ledger.done().expect("live ledger")
    }
    pub fn step(&mut self) -> Result<()> {
        if self.done() {
            return Ok(());
        }
        let tick = self.tick() as f64;
        if let Some(physics) = &mut self.physics {
            self.control.advance_world_step_rapier(
                tick,
                &mut self.motion,
                &mut self.environment,
                &mut self.tasks,
                &mut self.actions,
                &mut self.resources,
                &mut self.peer,
                &mut self.reports,
                &mut self.perceptions,
                &mut self.dispatch,
                &self.requests,
                &mut self.ledger,
                physics,
            )
        } else {
            self.control.advance_world_step(
                tick,
                &mut self.motion,
                &mut self.environment,
                &mut self.tasks,
                &mut self.actions,
                &mut self.resources,
                &mut self.peer,
                &mut self.reports,
                &mut self.perceptions,
                &mut self.dispatch,
                &self.requests,
                &mut self.ledger,
            )
        }
    }
    pub fn landed_away_from_charger(&self, id: &str) -> Result<bool> {
        let (_, a, e, _) = self.motion.activation_components(id)?;
        Ok(e.landed == Some(true)
            && !self
                .environment
                .flight_map()
                .near_station(e.pose(&a, &self.environment))?)
    }
    pub fn agent_observation(&self, id: &str) -> Result<Value> {
        self.control.agent_view(
            id,
            self.tick() as f64,
            &self.motion,
            &self.environment,
            &self.tasks,
            &self.actions,
            &self.resources,
            &self.peer,
            &self.reports,
            &self.perceptions,
            &self.ledger,
        )
    }
    pub fn coordinator_observation(&self) -> Result<Value> {
        self.control.coordinator_view(
            self.tick() as f64,
            &self.motion,
            &self.environment,
            &self.tasks,
            &self.actions,
            &self.resources,
            &self.peer,
            &self.reports,
            &self.perceptions,
            &self.dispatch,
            &self.requests,
            &self.ledger,
        )
    }
    pub fn snapshot(&self) -> Result<Value> {
        self.snapshot_reusing_events(&mut Vec::new())
    }

    /// Reuse a previous snapshot's event array without duplicating its objects.
    /// Check the entire prefix before moving it. On error the input is intact.
    pub fn snapshot_reusing_events(&self, previous: &mut Vec<Value>) -> Result<Value> {
        let entries = self.ledger.entries()?;
        if !entries.starts_with(previous) {
            return Err(invalid());
        }
        let mut w = self.control.project()?;
        merge(&mut w, self.extra.clone())?;
        merge(&mut w, self.environment.project()?)?;
        merge(&mut w, self.resources.project()?)?;
        merge(&mut w, self.requests.project()?)?;
        w["tick"] = json!(self.tick());
        w["failed"] = json!(self.ledger.failed()?);
        w["done"] = json!(self.done());
        w["events"] = Value::Null;
        w["agents"] = self.motion.project()?;
        w["tasks"] = self.tasks.project()?;
        if let Some(flow) = &self.tasks.flow {
            w["taskFlowState"] = json!(flow.state);
        }
        w["actions"] = self.actions.project()?;
        w["perceptions"] = self.perceptions.project()?;
        let mut communication = self.peer.project()?;
        let mut dispatch = self.dispatch.project()?;
        w["decisions"] = dispatch
            .as_object_mut()
            .ok_or_else(invalid)?
            .shift_remove("decisions")
            .ok_or_else(invalid)?;
        merge(&mut communication, dispatch)?;
        let mut reports = self.reports.project()?;
        if let Some(value) = reports
            .as_object_mut()
            .ok_or_else(invalid)?
            .shift_remove("reporting")
        {
            communication["reporting"] = value
        }
        merge(&mut w, reports)?;
        w["communication"] = communication;
        let mut events = std::mem::take(previous);
        events.extend_from_slice(&entries[events.len()..]);
        w["events"] = Value::Array(events);
        Ok(w)
    }
    fn refresh(&mut self) -> Result<()> {
        if let Some(physics) = self.physics.as_mut() {
            physics.sync_roadblocks(self.environment.physical_roadblocks()?)?
        }
        self.perceptions.refresh_owned(
            self.tick(),
            &self.motion,
            &self.environment,
            self.ray,
            self.physics.as_ref(),
        )
    }
}

#[path = "simulation_commands.rs"]
mod commands;
