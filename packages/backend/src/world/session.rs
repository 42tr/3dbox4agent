#[path = "geometry.rs"]
mod geometry;
use super::{camera, delta, device, journal::Journal, maintenance, metrics::metrics, stream};
use crate::common::*;
use axum::{
    body::{Body, Bytes},
    http::{header, HeaderMap, Method, Uri},
    response::Response,
};
use box_physics::Simulation;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    path::Path,
    time::Instant,
};
use uuid::Uuid;

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub enum Role {
    Admin,
    Observer,
    Agent(String),
    Coordinator(String),
}
impl Role {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::Observer => "observer",
            Self::Agent(_) => "agent",
            Self::Coordinator(_) => "coordinator",
        }
    }
    pub fn global(&self) -> bool {
        matches!(self, Self::Admin | Self::Observer)
    }
}
pub struct Frame {
    pub revision: u64,
    pub world: Bytes,
    pub cameras: Bytes,
    size: usize,
}
impl Frame {
    // HTTP responses and JSON WebSocket messages have different envelopes.
    // Both reuse the exact world and camera bytes retained for history.
    pub(super) fn envelope(&self, meta: &Value, patch: Option<&[u8]>) -> Vec<u8> {
        let mut bytes = encode(meta);
        debug_assert_eq!(bytes.last(), Some(&b'}'));
        bytes.pop();
        let payload = patch.unwrap_or(&self.world);
        bytes.reserve(payload.len() + self.cameras.len() + 32);
        bytes.extend_from_slice(if patch.is_some() {
            br#","patch":"#
        } else {
            br#","world":"#
        });
        bytes.extend_from_slice(payload);
        bytes.extend_from_slice(br#","cameraFrames":"#);
        bytes.extend_from_slice(&self.cameras);
        bytes.push(b'}');
        bytes
    }
}
pub struct Session {
    pub id: String,
    pub sim: Simulation,
    pub world: Value,
    pub scene: Value,
    pub revision: u64,
    pub status_revision: u64,
    pub speed: u32,
    pub running: bool,
    pub last_activity: Instant,
    pub closed: bool,
    pub failure: Option<&'static str>,
    pub credentials: HashMap<String, Role>,
    pub subscribers: Vec<stream::Subscriber>,
    pub transport: Value,
    pub frames: VecDeque<Frame>,
    pub cameras: Value,
    pub journal: Option<Journal>,
    experiment: Option<String>,
    context: Value,
    history_bytes: usize,
    budget: usize,
    roster: u64,
    memories: HashMap<String, Value>,
    steps: HashMap<String, Value>,
    edits: HashMap<String, (String, Value)>,
    previous: Value,
    cached_state: Option<Bytes>,
    // Scoped observations are independent of credentials. Verify the
    // current bearer and resolve its exact role on EVERY read, including hits.
    views: HashMap<(Role, bool), Bytes>,
    view_bytes: usize,
}
impl Session {
    pub fn new(
        sim: Simulation,
        scene: Value,
        experiment: Option<String>,
        runtime: &Value,
        parent: Option<Value>,
        dir: Option<&Path>,
        budget: usize,
    ) -> Api<(Self, Bytes)> {
        let id = Uuid::new_v4().to_string();
        let admin = token();
        let digest = hash(&admin);
        let world = sim.snapshot().map_err(internal)?;
        let mut context = json!({"version":1,"sessionId":id,"runtime":runtime});
        let mut metadata = json!({"sceneId":world["sceneId"],"seed":world["seed"],"policy":world["policy"],"physicsMode":world["physicsMode"],"sensorModel":world["sensorModel"].as_str().unwrap_or("geometry-v1"),"runtimeInstanceId":runtime["instanceId"],"runtime":runtime});
        if let Some(parent) = parent {
            context["forkedFrom"] = parent.clone();
            metadata["forkedFrom"] = parent;
        }
        if let Some(exp) = &experiment {
            metadata["experimentId"] = exp.clone().into()
        }
        let replay = runtime["replayJournalEnabled"] == true;
        if replay {
            metadata["scene"] = scene.clone()
        }
        let journal = dir
            .map(|dir| Journal::open(dir, &id, &digest, metadata, replay))
            .transpose()
            .map_err(|_| err(503, "journal_create_failed"))?;
        let counter =
            json!({"httpResponses":0,"httpBodyBytes":0,"streamMessages":0,"streamPayloadBytes":0});
        let mut session = Self {
            id,
            sim,
            world,
            scene,
            revision: 0,
            status_revision: 0,
            speed: 1,
            running: false,
            last_activity: Instant::now(),
            closed: false,
            failure: None,
            credentials: HashMap::from([(digest, Role::Admin)]),
            subscribers: Vec::new(),
            transport: json!({"version":1,"agent":counter,"coordinator":counter}),
            frames: VecDeque::new(),
            cameras: Value::Null,
            journal,
            experiment,
            context,
            history_bytes: 0,
            budget,
            roster: 0,
            memories: HashMap::new(),
            steps: HashMap::new(),
            edits: HashMap::new(),
            previous: Value::Null,
            cached_state: None,
            views: HashMap::new(),
            view_bytes: 0,
        };
        session.retain_frame(None)?;
        let mut created =
            json!({"adminToken":admin,"scene":session.scene,"recordingContext":session.context});
        if session.context.get("forkedFrom").is_some() {
            created["privateMemoryRestored"] = false.into()
        }
        let wire = session.encode_state(created);
        Ok((session, wire))
    }
    pub fn close(&mut self, reason: &str) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.running = false;
        if let Some(j) = &mut self.journal {
            j.close(self.revision, reason)
        }
        for sub in self.subscribers.drain(..) {
            sub.revoke()
        }
        self.credentials.clear();
    }
    pub fn meta(&self) -> Value {
        let mut v = json!({"revision":self.revision,"statusRevision":self.status_revision,"running":self.running,"speed":self.speed});
        if let Some(e) = self.failure {
            v["sessionError"] = e.into();
            if e == "world_step_failed" {
                v["simulationError"] = e.into()
            }
        }
        v
    }
    fn encode_state(&self, extras: Value) -> Bytes {
        let mut state = self.meta();
        state["sessionId"] = self.id.clone().into();
        state["geometryEditing"] = 1.into();
        state["metrics"] = metrics(&self.world);
        if let Some(exp) = &self.experiment {
            state["experimentId"] = exp.clone().into()
        }
        if let Some(parent) = self.context.get("forkedFrom") {
            state["forkedFrom"] = parent.clone()
        }
        if let Some(j) = &self.journal {
            state["journal"] = j.info()
        }
        maintenance::project(&self.world, &mut state);
        extend(&mut state, extras);
        let frame = self.frames.back().expect("live session owns a frame");
        debug_assert_eq!(frame.revision, self.revision);
        frame.envelope(&state, None).into()
    }
    fn state_with(&self, extras: Value) -> Response {
        json_bytes(200, self.encode_state(extras))
    }
    fn invalidate_views(&mut self) {
        self.cached_state = None;
        self.views.clear();
        self.view_bytes = 0;
    }
    pub fn observation(&self, role: &Role, include: bool) -> Api<Value> {
        let mut obs = match role {
            Role::Agent(id) => {
                if !array(&self.world["agents"]).iter().any(|a| a["id"] == *id) {
                    return Err(err(404, "agent_not_found"));
                }
                let mut view = self.sim.agent_observation(id).map_err(internal)?;
                if include {
                    view["device"] = device::snapshot(
                        &self.world,
                        &self.previous,
                        &view,
                        self.revision,
                        view["self"]["flightState"] == "landed"
                            && self.sim.landed_away_from_charger(id).map_err(internal)?,
                    );
                }
                view
            }
            Role::Coordinator(id) => {
                let mut view = self.sim.coordinator_observation().map_err(internal)?;
                if !id.is_empty() {
                    view["coordinatorId"] = id.clone().into()
                }
                if include {
                    view["fixedSensors"] = device::fixed(&self.world)
                }
                view
            }
            _ => return Err(forbidden()),
        };
        if let Some(v) = self.world["geometryEdits"].get("revision") {
            obs["geometryRevision"] = v.clone()
        }
        if let Some(e) = self.failure {
            obs["sessionError"] = e.into();
            if e == "world_step_failed" {
                obs["simulationError"] = e.into()
            }
        }
        Ok(obs)
    }
    fn push_frame(&mut self, world: Bytes, cameras: Bytes) {
        let size = world.len()
            + cameras.len()
            + format!(
                "{{\"revision\":{},\"world\":,\"cameraFrames\":}}\n",
                self.revision
            )
            .len();
        self.frames.push_back(Frame {
            revision: self.revision,
            world,
            cameras,
            size,
        });
        self.history_bytes += size;
        while self.frames.len() > 1
            && (self.frames.len() > 2000 || self.history_bytes > self.budget)
        {
            self.history_bytes -= self.frames.pop_front().unwrap().size;
        }
    }
    fn needs_delta(&self, revision: u64) -> bool {
        self.journal
            .as_ref()
            .is_some_and(|j| j.snapshots && revision % 64 != 0)
            || self.subscribers.iter().any(stream::Subscriber::delta)
    }
    fn retain_frame(&mut self, patch: Option<&Value>) -> Api<()> {
        let world: Bytes = encode(&self.world).into();
        let refresh = self.frames.is_empty() || camera::refresh_due(&self.world);
        let cameras: Bytes = if refresh {
            self.cameras = camera::capture(&self.world, &self.cameras);
            encode(&self.cameras).into()
        } else {
            self.frames.back().unwrap().cameras.clone()
        };
        self.push_frame(world.clone(), cameras);
        if let Some(j) = &mut self.journal {
            if let Err(e) = j.append(self.revision, &self.world, &world, patch) {
                self.failure = Some("journal_write_failed");
                self.running = false;
                self.status_revision += 1;
                return Err(err(503, "journal_write_failed")
                    .with("journalFailure", json!({"code":e.code(),"status":e.0})));
            }
        }
        Ok(())
    }
    pub fn record(&mut self) -> Api<()> {
        // The ledger only appends. The simulation verifies the prefix and
        // transfers its allocation, so diff only needs to visit new events.
        let events = self.world["events"]
            .as_array_mut()
            .expect("world event array");
        let old_events = events.len();
        let world = self.sim.snapshot_reusing_events(events).map_err(internal)?;
        let mut previous = std::mem::replace(&mut self.world, world);
        self.revision += 1;
        self.invalidate_views();
        let need_delta = self.needs_delta(self.revision);
        let patch = need_delta.then(|| delta::advanced(&previous, &self.world, old_events));
        let written = self.retain_frame(patch.as_ref());
        if previous["tick"] != self.world["tick"] {
            // Device velocity needs the preceding tick, not another copy of
            // the agent tree. Move it out before dropping the old snapshot.
            self.previous = json!({"tick":previous["tick"]});
            self.previous["agents"] = previous["agents"].take();
        }
        stream::publish(self, false, old_events, patch.as_ref());
        written
    }
    pub fn set_running(&mut self, on: bool) {
        self.running = on;
        self.status_revision += 1;
        self.invalidate_views();
        stream::publish(self, true, 0, None);
    }
    pub fn step(&mut self) -> Api<bool> {
        if self.sim.done() {
            self.running = false;
            return Ok(false);
        }
        let advance = (|| -> Result<(), box_physics::SimulationError> {
            self.sim.step()?;
            if let Some(id) = &self.experiment {
                if self.sim.tick() == 50 && !self.sim.done() {
                    let target = if id == "transport-interruption-v1" {
                        Some("vehicle-4".to_owned())
                    } else {
                        let snapshot = self.sim.snapshot()?;
                        array(&snapshot["tasks"])
                            .iter()
                            .find(|t| t["id"] == "deliver" && t["status"] == "active")
                            .and_then(|t| t["assignee"].as_str())
                            .map(str::to_owned)
                    };
                    if let Some(agent) = target {
                        let result = self.sim.command("fault", "", &json!({"agentId":agent}))?;
                        if result["ok"] != true && result["reason"] != "agent_unavailable" {
                            return Err(box_physics::SimulationError::from_reason(
                                "intervention failed",
                            ));
                        }
                    }
                }
            }
            Ok(())
        })();
        if let Err(e) = advance {
            tracing::error!(%e,"world step failed");
            self.failure = Some("world_step_failed");
            self.set_running(false);
            return Err(err(503, "world_step_failed"));
        }
        if self.sim.done() {
            self.running = false;
            self.status_revision += 1
        }
        self.record()?;
        Ok(true)
    }
    // Only Control's admin requests opt in. Full history, journal, reports
    // and device observations keep their existing representation.
    fn progress_state(&self, after: u64, extras: Value) -> Response {
        let events = array(&self.world["events"]);
        let offset = usize::try_from(after).ok().filter(|n| *n <= events.len()).unwrap_or(0);
        let actions = array(&self.world["actions"]);
        let mut out = self.meta();
        extend(&mut out, extras);
        out["eventOffset"] = offset.into();
        out["actionCount"] = actions.len().into();
        out["world"] = select(&self.world, &["tick", "done", "failed"]);
        out["world"]["events"] = Value::Array(events[offset..].to_vec());
        out["world"]["tasks"] = Value::Array(array(&self.world["tasks"]).iter()
            .map(|task| select(task, &["id", "status"])).collect());
        if self.world["sceneId"] == box_physics::GARDEN_MAZE_ID {
            // Local sensors and gate validation need the rover's pose,
            // any unfinished action, and proof of its most recent move.
            let last_move = actions.iter().rposition(|a| a["type"] == "move" && a["agentId"] == "rover-1");
            let keep = actions.iter().enumerate().filter_map(|(i, a)| {
                (Some(i) == last_move || matches!(s(&a["status"]), "pending" | "accepted")).then_some(a)
            }).collect::<Vec<_>>();
            out["world"]["agents"] = self.world["agents"].clone();
            out["world"]["actions"] = json!(keep);
        } else {
            maintenance::project(&self.world, &mut out);
        }
        ok(&out)
    }
    fn advance(&mut self, q: &Value) -> Api<Response> {
        let count = q
            .get("count")
            .map_or(Some(1), Value::as_u64)
            .filter(|n| (1..=1000).contains(n))
            .ok_or_else(|| bad("invalid_step_count"))?;
        let key = q.get("requestId");
        if let Some(k) = key {
            if count != 1 || !token_id(s(k), 64) || !q["expectedRevision"].is_u64() {
                return Err(bad("invalid_step_request"));
            }
            if let Some(prior) = self.steps.get(s(k)) {
                if prior["expectedRevision"] != q["expectedRevision"] {
                    return Err(conflict("step_request_conflict"));
                }
                let out = json!({"executed":prior["executed"],"receipt":prior,"duplicate":true});
                return Ok(match q["progressEventsAfter"].as_u64() {
                    Some(after) => self.progress_state(after, out),
                    None => self.state_with(out),
                });
            }
            if self.steps.len() >= 10000 {
                return Err(err(429, "step_receipt_limit"));
            }
        }
        if q.get("expectedRevision")
            .is_some_and(|v| v != self.revision)
        {
            return Err(conflict("world_revision_changed").with("revision", self.revision));
        }
        if self.running {
            return Err(conflict("session_running"));
        }
        let mut executed = 0;
        for _ in 0..count {
            if !self.step()? {
                break;
            }
            executed += 1;
        }
        let mut out = json!({"executed":executed});
        if let Some(k) = key {
            let receipt = json!({"requestId":k,"expectedRevision":q["expectedRevision"],"revision":self.revision,"tick":self.sim.tick(),"executed":executed});
            self.steps.insert(s(k).to_owned(), receipt.clone());
            out["receipt"] = receipt;
            out["duplicate"] = false.into();
        }
        Ok(match q["progressEventsAfter"].as_u64() {
            Some(after) => self.progress_state(after, out),
            None => self.state_with(out),
        })
    }
    fn history(&self, q: &HashMap<String, String>) -> Api<Response> {
        let after = q
            .get("after")
            .map_or(Ok(-1), |v| v.parse::<i64>())
            .map_err(|_| bad("invalid_revision"))?;
        if !(-1..=9_007_199_254_740_991).contains(&after) {
            return Err(bad("invalid_revision"));
        }
        let limit = q
            .get("limit")
            .map_or(Ok(2000), |v| v.parse::<usize>())
            .map_err(|_| bad("invalid_history_cursor"))?;
        let through = q
            .get("through")
            .map_or(Ok(self.revision), |v| v.parse::<u64>())
            .map_err(|_| bad("invalid_history_cursor"))?;
        if limit < 1
            || q.contains_key("limit") && limit > 100
            || q.contains_key("through") && (through > self.revision || (through as i64) < after)
        {
            return Err(bad("invalid_history_cursor"));
        }
        let camera = q.get("camera").is_none_or(|v| v != "0");
        let mut out = self.meta();
        out["sessionId"] = self.id.clone().into();
        if let Some(parent) = self.context.get("forkedFrom") {
            out["forkedFrom"] = parent.clone()
        }
        out["truncated"] = json!(after < (self.frames[0].revision as i64) - 1);
        let mut size = 0;
        let mut last = None;
        let frames: Vec<_> = self
            .frames
            .iter()
            .filter(|f| f.revision as i64 > after && f.revision <= through)
            .take(limit)
            .take_while(|f| {
                if size > 0 && q.contains_key("limit") && size + f.size > 8 << 20 {
                    return false;
                }
                size += f.size;
                last = Some(f.revision);
                true
            })
            .collect();
        if q.contains_key("limit") || q.contains_key("through") {
            out["through"] = through.into();
            out["nextAfter"] = json!(last.filter(|&n| n < through))
        }
        // Slow readers hold shared frame references. They never pin the
        // session lock or allocate a full second copy of a history window.
        let mut head = encode(&out);
        head.pop();
        head.extend_from_slice(br#","frames":["#);
        let mut chunks = Vec::<Bytes>::with_capacity(2 + frames.len() * 5);
        chunks.push(head.into());
        for (i, frame) in frames.iter().enumerate() {
            let sep = if i == 0 { "" } else { "," };
            chunks.push(format!(r#"{sep}{{"revision":{},"world":"#, frame.revision).into());
            chunks.push(frame.world.clone());
            if camera {
                chunks.push(Bytes::from_static(br#","cameraFrames":"#));
                chunks.push(frame.cameras.clone());
            }
            chunks.push(Bytes::from_static(b"}"));
        }
        chunks.push(Bytes::from_static(b"]}"));
        let len = chunks.iter().map(Bytes::len).sum::<usize>();
        let stream =
            futures_util::stream::iter(chunks.into_iter().map(Ok::<_, std::convert::Infallible>));
        let mut response = json_bytes(200, Body::from_stream(stream));
        response
            .headers_mut()
            .insert(header::CONTENT_LENGTH, len.into());
        Ok(response)
    }
    fn credential(&mut self, role: Role, delete: bool, input: &Value) -> Api<Response> {
        let existed = self.credentials.values().any(|r| r == &role);
        if let Role::Coordinator(id) = &role {
            if !id.is_empty() {
                if !token_id(id, 40) {
                    return Err(bad("invalid_coordinator_id"));
                }
                if let Some(r) = input.get("expectedRosterRevision") {
                    if !r.is_u64() {
                        return Err(bad("invalid_roster_revision"));
                    }
                    if r != self.roster {
                        return Err(conflict("coordinator_roster_changed"));
                    }
                }
                if delete && !existed {
                    return Err(err(404, "coordinator_not_found"));
                }
                if !existed
                    && self
                        .credentials
                        .values()
                        .filter(|r| matches!(r,Role::Coordinator(v)if !v.is_empty()))
                        .count()
                        >= 16
                {
                    return Err(conflict("coordinator_limit"));
                }
            } else if delete {
                return Err(missing());
            }
            self.roster += 1;
        }
        if let Role::Agent(id) = &role {
            if delete {
                return Err(missing());
            }
            if !array(&self.world["agents"]).iter().any(|a| a["id"] == *id) {
                return Err(err(404, "agent_not_found"));
            }
        }
        self.credentials.retain(|_, r| r != &role);
        self.subscribers.retain(|sub| {
            if sub.role == role {
                sub.revoke();
                false
            } else {
                true
            }
        });
        let mut payload = json!({});
        match &role {
            Role::Coordinator(id) if !id.is_empty() => {
                payload = json!({"coordinatorId":id,"rosterRevision":self.roster})
            }
            Role::Agent(id) => payload["agentId"] = id.clone().into(),
            Role::Observer if !delete => payload["sessionId"] = self.id.clone().into(),
            _ => (),
        }
        if delete {
            payload["revoked"] = true.into();
            return Ok(ok(&payload));
        }
        let secret = token();
        payload[format!("{}Token", role.name())] = secret.clone().into();
        self.credentials.insert(hash(&secret), role);
        Ok(response(201, &payload))
    }
    fn roster(&self) -> Value {
        let mut names: Vec<_> = self
            .credentials
            .values()
            .filter_map(|r| {
                if let Role::Coordinator(id) = r {
                    Some(id)
                } else {
                    None
                }
            })
            .collect();
        names.sort_unstable();
        json!({"version":1,"sessionId":self.id,"rosterRevision":self.roster,"worldRevision":self.revision,"tick":self.sim.tick(),"legacyCredentialActive":names.iter().any(|n|n.is_empty()),"named":names.iter().filter(|v|!v.is_empty()).map(|id|json!({"id":id})).collect::<Vec<_>>()})
    }
    fn memory(&mut self, id: &str, write: bool, input: &Value) -> Api<Response> {
        let current = self
            .memories
            .entry(id.to_owned())
            .or_insert_with(|| json!({"revision":0,"value":{}}));
        if write {
            let expected = input["expectedRevision"]
                .as_u64()
                .ok_or_else(|| bad("invalid_memory"))?;
            if !input["value"].is_object() {
                return Err(bad("invalid_memory"));
            }
            if encode(&input["value"]).len() > 8192 {
                return Err(err(413, "memory_too_large"));
            }
            if current["revision"] != expected {
                return Err(conflict("memory_revision_conflict")
                    .with("revision", current["revision"].clone()));
            }
            *current = json!({"revision":expected+1,"value":input["value"]});
        }
        Ok(ok(current))
    }
    fn camera(&self, id: &str, q: &HashMap<String, String>) -> Api<Response> {
        let revision = q
            .get("revision")
            .map_or(Ok(self.revision), |v| v.parse())
            .map_err(|_| bad("invalid_revision"))?;
        let (old, old_camera);
        let (world, cameras) = if revision == self.revision {
            (&self.world, &self.cameras)
        } else {
            let frame = self
                .frames
                .iter()
                .find(|f| f.revision == revision)
                .ok_or_else(|| err(404, "camera_revision_not_retained"))?;
            old = parse(&frame.world)?;
            old_camera = parse(&frame.cameras)?;
            (&old, &old_camera)
        };
        let agent = array(&world["agents"])
            .iter()
            .find(|a| a["id"] == id)
            .ok_or_else(|| err(404, "agent_not_found"))?;
        let rendered;
        let frame = if cameras.get(id).is_some() && q.keys().all(|k| k == "revision") {
            &cameras[id]
        } else {
            rendered = camera::render(world, agent, q)?;
            &rendered
        };
        Response::builder()
            .header(header::CONTENT_TYPE, "image/svg+xml")
            .header("x-camera-agent", id)
            .header("x-camera-tick", u(&frame["tick"]))
            .header("x-camera-revision", revision)
            .body(s(&frame["svg"]).to_owned().into())
            .map_err(internal)
    }
    fn lidar(&mut self, id: &str, input: &Value) -> Api<Response> {
        let agent = array(&self.world["agents"])
            .iter()
            .find(|a| a["id"] == id)
            .ok_or_else(|| err(404, "agent_not_found"))?;
        if agent["disabled"] == true {
            return Err(conflict("agent_unavailable"));
        }
        let limit = agent["sensorRange"]
            .as_f64()
            .unwrap_or_else(|| n(&self.world["sensorRange"]))
            .min(1000.);
        let range = input.get("range").map_or(limit.min(30.), n);
        let count = input.get("count").map_or(36, u);
        if input
            .as_object()
            .is_none_or(|m| m.keys().any(|k| k != "count" && k != "range"))
            || !(4..=72).contains(&count)
            || range <= 0.
            || range > limit
        {
            return Err(bad("invalid_lidar_parameters"));
        }
        let origin = camera::origin(&self.world, agent);
        let distances = self
            .sim
            .lidar(&self.world, id, n(&origin["z"]), count as u32, range)
            .map_err(internal)?;
        Ok(ok(
            &json!({"version":1,"agentId":id,"tick":self.sim.tick(),"worldRevision":self.revision,"origin":origin,"maxRange":range,"distances":distances}),
        ))
    }
    fn authorize(&mut self, headers: &HeaderMap) -> Api<Role> {
        if self.closed {
            return Err(err(404, "session_not_found"));
        }
        let key = hash(bearer(headers).ok_or_else(auth_error)?);
        let role = self.credentials.get(&key).cloned().ok_or_else(auth_error)?;
        self.last_activity = Instant::now();
        Ok(role)
    }
    fn read_scope(role: &Role, path: &[&str]) -> Option<Role> {
        match path {
            [] if role.global() => Some(Role::Admin),
            ["observations", id]
                if *role == Role::Admin || matches!(role,Role::Agent(a) if a==id) =>
            {
                Some(Role::Agent((*id).to_owned()))
            }
            ["coordinator", "observation"] => match role {
                Role::Admin => Some(Role::Coordinator(String::new())),
                Role::Coordinator(_) => Some(role.clone()),
                _ => None,
            },
            _ => None,
        }
    }
    // Hot polls need neither a blocking task nor a shared simulation permit.
    // The caller holds the same session lock used for a step or a revocation.
    pub(super) fn cached_get(&mut self, uri: &Uri, headers: &HeaderMap) -> Option<Api<Response>> {
        if uri.query().is_some_and(|q| q.contains("progressEventsAfter")) {
            return None;
        }
        if self.cached_state.is_none() && self.views.is_empty() {
            return None;
        }
        let resource = uri.path().strip_suffix('/').unwrap_or(uri.path());
        let path: Vec<_> = resource.split('/').skip(3).collect();
        let role = match self.authorize(headers) {
            Ok(role) => role,
            Err(e) => return Some(Err(e)),
        };
        let scope = Self::read_scope(&role, &path)?;
        let include = query(uri).get("include").is_some_and(|v| v == "device");
        let bytes = if scope.global() {
            self.cached_state.clone()
        } else {
            self.views.get(&(scope.clone(), include)).cloned()
        }?;
        Some(Ok(self.measured(&scope, bytes, role != Role::Admin)))
    }
    fn state_response(&mut self) -> Response {
        if self.cached_state.is_none() {
            self.cached_state = Some(self.encode_state(Value::Null))
        }
        json_bytes(200, self.cached_state.clone().unwrap())
    }
    fn http_observation(&mut self, role: Role, include: bool, measure: bool) -> Api<Response> {
        let mut obs = self.observation(&role, include)?;
        if matches!(role, Role::Coordinator(_)) {
            obs["worldRevision"] = self.revision.into()
        }
        let bytes: Bytes = encode(&obs).into();
        if self.view_bytes + bytes.len() <= 512 * 1024 {
            if let Some(old) = self.views.insert((role.clone(), include), bytes.clone()) {
                self.view_bytes -= old.len();
            }
            self.view_bytes += bytes.len();
        }
        Ok(self.measured(&role, bytes, measure))
    }
    fn measured(&mut self, role: &Role, bytes: Bytes, measure: bool) -> Response {
        if measure && !role.global() {
            let metrics = &mut self.transport[role.name()];
            metrics["httpResponses"] = (u(&metrics["httpResponses"]) + 1).into();
            metrics["httpBodyBytes"] = (u(&metrics["httpBodyBytes"]) + bytes.len() as u64).into();
        }
        json_bytes(200, bytes)
    }
    fn command(&mut self, op: &str, actor: &str, input: &Value) -> Api<Response> {
        let code = match op {
            "actions" => "invalid_action",
            "cancel" => "invalid_request_id",
            "fault" => "invalid_fault",
            "decisions" => "invalid_decision",
            "proposals" => "invalid_task_proposal",
            "revocations" => "invalid_revocation",
            "message" => "invalid_message",
            "roadblock" => "invalid_roadblock",
            "terrain-effect" => "invalid_effect",
            "equipment-commands" => "invalid_equipment_command",
            _ => "invalid_command",
        };
        let result = self.sim.command(op, actor, input).map_err(|e| {
            tracing::debug!(%e,op,"invalid world command");
            err(
                if matches!(op, "fault" | "equipment-commands") {
                    400
                } else {
                    409
                },
                code,
            )
        })?;
        if result["ok"] != true {
            let reason = result["reason"].as_str().unwrap_or(code);
            let mut e = err(
                match reason {
                    "invalid_fault" | "invalid_equipment_command" => 400,
                    "equipment_not_found" => 404,
                    _ => 409,
                },
                reason,
            );
            if let Some(id) = result.get("agentId") {
                e = e.with("agentId", id.clone())
            }
            return Err(e);
        }
        if result["duplicate"] != true && result["changed"] != false {
            self.record()?
        }
        let field = match op {
            "actions" | "cancel" => Some("action"),
            "decisions" => Some("decision"),
            "proposals" => Some("proposal"),
            "revocations" => Some("revocation"),
            "evidence" | "sample-reports" => Some("report"),
            _ => None,
        };
        if let Some(key) = field {
            return Ok(ok(&select(&result, &[key, "duplicate"])));
        }
        if op == "equipment-commands" {
            let mut out = select(&result, &["action", "duplicate"]);
            out["command"] = maintenance::command(&self.world, &result["action"])?;
            return Ok(ok(&out));
        }
        let extras = select(
            &result,
            &[
                "changed",
                "roadblock",
                "replanned",
                "waiting",
                "messageId",
                "duplicate",
            ],
        );
        if op == "message" && !actor.is_empty() {
            return Ok(ok(&extras));
        }
        Ok(self.state_with(extras))
    }
    pub fn request(
        &mut self,
        method: Method,
        uri: &Uri,
        headers: &HeaderMap,
        input: &Value,
    ) -> Api<Response> {
        let role = self.authorize(headers)?;
        let resource = uri.path().strip_suffix('/').unwrap_or(uri.path());
        let parts: Vec<_> = resource.split('/').skip(3).collect();
        let path = parts.as_slice();
        let q = query(uri);
        let include = q.get("include").is_some_and(|v| v == "device");
        let admin = role == Role::Admin;
        let post = method == Method::POST;
        let delete = method == Method::DELETE;
        if !admin && role == Role::Observer && method != Method::GET {
            return Err(forbidden());
        }
        if let Some(failure) = self.failure.filter(|_| {
            post && path != ["pause"]
                || delete && !path.is_empty() && path != ["observer", "credentials"]
        }) {
            let mut e = err(503, failure);
            if let Some(f) = self.journal.as_ref().and_then(|j| j.failure.as_ref()) {
                e = e.with("journalFailure", json!({"code":f.code(),"status":f.0}))
            }
            return Err(e);
        }
        let geometry = u(&self.world["geometryEdits"]["revision"]);
        if geometry > 0
            && !admin
            && post
            && !matches!(path.last(), Some(&"lidar" | &"memory" | &"cancel"))
            && headers
                .get("x-3dbox-geometry-revision")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok())
                != Some(geometry)
        {
            return Err(conflict("geometry_revision_changed"));
        }
        let own = |id: &str| admin || matches!(&role,Role::Agent(a) if a==id);
        if method == Method::GET {
            if admin && path.is_empty() {
                if let Some(after) = q.get("progressEventsAfter").and_then(|v| v.parse().ok()) {
                    return Ok(self.progress_state(after, Value::Null));
                }
            }
            if let Some(scope) = Self::read_scope(&role, path) {
                return if scope.global() {
                    Ok(self.state_response())
                } else {
                    self.http_observation(scope, include, !admin)
                };
            }
        }
        match (method.as_str(), path) {
            ("GET", ["observer"]) => {
                return if role == Role::Observer {
                    Ok(self.state_with(json!({"role":"observer","scene":self.scene,"recordingContext":self.context})))
                } else {
                    Err(forbidden())
                }
            }
            ("GET", ["history"]) if role.global() => return self.history(&q),
            ("GET", ["agents", id, "camera"]) if role.global() || own(id) => {
                return self.camera(id, &q)
            }
            ("POST", ["agents", id, "lidar"]) if own(id) => return self.lidar(id, input),
            ("GET" | "POST", ["agents", id, "memory"]) if own(id) && !admin => {
                return self.memory(id, post, input)
            }
            ("POST", ["agents", id, "messages"]) if own(id) && !admin => {
                if input.get("from").is_some_and(|v| v != *id) {
                    return Err(forbidden());
                }
                return self.command("message", id, input);
            }
            ("GET" | "POST", ["agents", id, "equipment-commands"]) if own(id) => {
                if !matches!(
                    s(&self.world["sceneId"]),
                    "industrial-park-v2" | "industrial-park-contention-v1"
                ) {
                    return Err(err(404, "industrial_park_scene_not_found"));
                }
                let obs = self
                    .sim
                    .agent_observation(id)
                    .map_err(|_| err(404, "agent_not_found"))?;
                if post {
                    let prepared = maintenance::prepare(&self.world, id, &obs, input)?;
                    return self.command("equipment-commands", id, &prepared);
                }
                return Ok(ok(&maintenance::equipment(&self.world, id, &obs)));
            }
            ("POST", ["agents", id, op @ ("actions" | "evidence" | "sample-reports")])
            | ("POST", ["agents", id, "actions", op @ "cancel"])
                if own(id) =>
            {
                if input.get("agentId").is_some_and(|v| v != *id) {
                    return Err(forbidden());
                }
                return self.command(op, id, input);
            }
            ("POST", ["coordinator", op @ ("decisions" | "revocations" | "proposals")])
                if admin || matches!(role, Role::Coordinator(_)) =>
            {
                let actor = if let Role::Coordinator(name) = &role {
                    name.as_str()
                } else {
                    ""
                };
                let prior = array(&self.world[*op]).iter().find(|v| {
                    v["requestId"] == input["requestId"]
                        && (*op != "decisions" || v["actor"] == "external")
                });
                if prior.is_some_and(|p| s(&p["coordinatorId"]) != actor) {
                    return Err(conflict("request_id_conflict"));
                }
                if *op == "decisions" {
                    if let Some(rev) = input.get("expectedRevision") {
                        if !rev.is_u64() {
                            return Err(bad("invalid_revision"));
                        }
                        if prior.is_none() && rev != self.revision {
                            return Err(conflict("world_revision_changed"));
                        }
                    }
                    if let Some(guard) = input.get("requirePaused") {
                        if !guard.is_boolean() {
                            return Err(bad("invalid_pause_guard"));
                        }
                        if guard == true && prior.is_none() && self.running {
                            return Err(conflict("world_running"));
                        }
                    }
                }
                return self.command(op, actor, input);
            }
            _ if !admin => return Err(forbidden()),
            _ => (),
        }
        match (method.as_str(), path) {
            ("GET", ["recording-context"]) => Ok(ok(
                &json!({"sessionId":self.id,"recordingContext":self.context}),
            )),
            ("GET", ["step-receipts", id]) => self
                .steps
                .get(*id)
                .map(ok)
                .ok_or_else(|| err(404, "step_receipt_not_found")),
            ("GET", ["observation-transport"]) => Ok(ok(&self.transport)),
            ("GET", ["coordinators"]) => Ok(ok(&self.roster())),
            ("POST" | "DELETE", ["observer", "credentials"]) => {
                self.credential(Role::Observer, delete, input)
            }
            ("POST", ["coordinator", "credentials"]) => {
                self.credential(Role::Coordinator(String::new()), false, input)
            }
            ("POST" | "DELETE", ["coordinators", name, "credentials"]) => {
                self.credential(Role::Coordinator((*name).into()), delete, input)
            }
            ("POST", ["agents", id, "credentials"]) => {
                self.credential(Role::Agent((*id).into()), false, input)
            }
            ("POST", [op @ ("scene-geometry" | "scene-geometry-preview")]) => {
                self.geometry(input, *op == "scene-geometry-preview")
            }
            ("POST", ["step"]) => self.advance(input),
            ("POST", ["run"]) => {
                if self.sim.done() {
                    return Err(conflict("world_finished"));
                }
                self.speed = input
                    .get("speed")
                    .map_or(Some(1), Value::as_u64)
                    .filter(|v| matches!(v, 1 | 2 | 5))
                    .ok_or_else(|| bad("invalid_speed"))? as u32;
                self.set_running(true);
                Ok(self.state_response())
            }
            ("POST", ["pause"]) => {
                self.set_running(false);
                Ok(self.state_response())
            }
            (
                "POST",
                [op @ ("fault"
                | "low-energy"
                | "communication-outage"
                | "roadblock"
                | "terrain-effect"
                | "dispatch-mode"
                | "message"
                | "assign")],
            ) => self.command(op, "", input),
            ("DELETE", []) => {
                self.close("deleted");
                Ok(ok(&json!({"ok":true})))
            }
            _ => Err(missing()),
        }
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.close("server_shutdown")
    }
}

impl Session {
    // Reuse the exact encoded frame bytes in the immutable report. This avoids
    // materializing up to 2,000 copies of the entire scene as JSON trees.
    pub fn archive(&self) -> Api<(Vec<Bytes>, Value)> {
        let w = &self.world;
        let first = self.frames[0].revision;
        let format = if w.get("geometryEdits").is_some() {
            "3dbox-prototype-v2"
        } else {
            "3dbox-prototype-v1"
        };
        let coverage = json!({"start":if first==0&&self.context.get("forkedFrom").is_none(){"complete"}else{"partial"},
          "end":if self.sim.done(){"finished"}else{"unfinished"},"revisionRange":[first,self.revision]});
        let mut out = json!({"format":format,"source":"server","recordingContext":self.context,
            "config":{"seed":w["seed"],"policy":w["policy"],"sceneId":w["sceneId"],"scene":self.scene},
            "metrics":metrics(w),"events":w["events"],"coverage":coverage});
        let mut orders = json!({});
        maintenance::project(w, &mut orders);
        for (from, to) in [
            ("maintenanceOrder", "maintenance_order"),
            ("maintenanceContention", "maintenance_contention"),
        ] {
            if let Some(v) = orders.get_mut(from) {
                out[to] = v.take()
            }
        }
        let mut bytes = encode(&out);
        bytes.pop();
        bytes.extend_from_slice(b",\"frames\":[");
        let mut chunks = Vec::with_capacity(self.frames.len() * 2 + 2);
        chunks.push(Bytes::from(bytes));
        for (i, f) in self.frames.iter().enumerate() {
            if i > 0 {
                chunks.push(Bytes::from_static(b","));
            }
            if f.cameras.len() > 2 {
                chunks.push(f.world.slice(..f.world.len() - 1));
                chunks.push(Bytes::from_static(br#","cameraFrames":"#));
                chunks.push(f.cameras.clone());
                chunks.push(Bytes::from_static(b"}"));
            } else {
                chunks.push(f.world.clone());
            }
        }
        chunks.push(Bytes::from_static(b"]}"));
        Ok((
            chunks,
            json!({"format":format,"scene":w["sceneId"],"revision":self.revision,"coverage":coverage}),
        ))
    }
}
