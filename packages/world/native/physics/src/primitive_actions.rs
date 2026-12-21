//! Additional, bounded intentions which previously ran only in the
//! kinematic JavaScript engine. They participate in the normal action log,
//! cancellation, ownership and snapshot lifecycle.
use super::*;
use crate::{
    world_environment::primitive::Pose, world_execution::Execution, world_motion::Motion,
    world_perceptions::sensor_distance as distance,
};
use serde_json::{json, Value};

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Direction {
    bearing_deg: f64,
    distance_m: f64,
    start: Point,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Survey {
    TerrainScan {
        bearing_deg: f64,
        radius_m: f64,
    },
    MarkAccessPoint {
        scan_request_id: String,
        point_index: usize,
    },
}
pub fn direction_range(role: &str, mobility: &str) -> (f64, f64) {
    match role {
        "drone" | "scout" => (1.0, 60.0),
        "rover" => (0.5, 30.0),
        "vehicle" => (0.5, 40.0),
        "robot" => (0.2, 15.0),
        "boat" => (1.0, 50.0),
        "relay" => (0.5, 25.0),
        _ => match mobility {
            "air" => (1.0, 60.0),
            "water" => (1.0, 50.0),
            _ => (0.5, 25.0),
        },
    }
}
fn offset([x, y]: [f64; 2], bearing: f64, length: f64) -> [f64; 2] {
    let rad = bearing * std::f64::consts::PI / 180.0;
    [x + rad.sin() * length, y - rad.cos() * length]
}
impl Direction {
    fn target(&self, env: &WorldEnvironment, m: &Motion, e: &Execution) -> Result<[f64; 2]> {
        let end = offset(
            [self.start.x, self.start.y],
            self.bearing_deg,
            self.distance_m,
        );
        env.straight(e.pose(m, env), e.mobility_kind(), end)
    }
    pub(super) fn result(&self, m: &Motion) -> Value {
        let completed = distance(m.x - self.start.x, m.y - self.start.y).min(self.distance_m);
        json!({"position":{"x":m.x,"y":m.y},"completedM":completed,"remainingM":(self.distance_m-completed).max(0.0)})
    }
}
fn surveyor(e: &Execution) -> bool {
    e.role == "rover"
        && e.mobility_kind() == "ground"
        && e.capabilities
            .iter()
            .any(|s| matches!(s.as_str(), "inspect" | "confirm" | "guide" | "sample"))
}
pub(crate) fn prepare(
    input: &Value,
    action: &mut Value,
    m: &Motion,
    e: &Execution,
    env: &WorldEnvironment,
    kinematic: bool,
) -> Result<Option<&'static str>> {
    let bad = Some("invalid_action");
    if let Some(source) = input.get("survey") {
        if input["type"] != "scan" || input.get("taskId").is_some() {
            return Ok(bad);
        }
        let Ok(survey) = serde_json::from_value::<Survey>(source.clone()) else {
            return Ok(bad);
        };
        match &survey {
            Survey::TerrainScan {
                bearing_deg,
                radius_m,
            } => {
                if !(0.0..360.0).contains(bearing_deg)
                    || !(2.0..=env.sensor_radius(e).min(30.0)).contains(radius_m)
                {
                    return Ok(bad);
                }
            }
            Survey::MarkAccessPoint {
                scan_request_id,
                point_index,
            } => {
                if !token(scan_request_id) || *point_index >= 75 {
                    return Ok(bad);
                }
            }
        }
        if !surveyor(e) {
            return Ok(Some("missing_capability"));
        }
        action["survey"] = json!(survey);
    }
    if let Some(reason) = flight::prepare(input, action, m, e, env, kinematic)? {
        return Ok(Some(reason));
    }
    if let Some(d) = input.get("direction") {
        if input["type"] != "move"
            || ["target", "taskId", "vertical", "flightControl"]
                .iter()
                .any(|&k| input.get(k).is_some())
            || !d.as_object().is_some_and(|o| o.len() == 2)
        {
            return Ok(bad);
        }
        let (Some(bearing_deg), Some(distance_m)) =
            (d["bearingDeg"].as_f64(), d["distanceM"].as_f64())
        else {
            return Ok(bad);
        };
        let (min, max) = direction_range(&e.role, e.mobility_kind());
        if !(0.0..360.0).contains(&bearing_deg) || !(min..=max).contains(&distance_m) {
            return Ok(bad);
        }
        if !kinematic {
            return Ok(Some("directional_motion_unavailable"));
        }
        let direction = Direction {
            bearing_deg,
            distance_m,
            start: Point {
                x: m.x,
                y: m.y,
                z: None,
            },
        };
        let [x, y] = direction.target(env, m, e)?;
        action["target"] = json!({"x":x,"y":y});
        action["direction"] = json!(direction);
        action["result"] = direction.result(m);
    }
    Ok(None)
}

impl Action {
    pub(super) fn prepare_device(
        &mut self,
        state: &mut ActivationState,
        env: &WorldEnvironment,
        route: &mut Option<Vec<[f64; 2]>>,
    ) -> Result<()> {
        if state.air && self.prepare_air_motion(state, env, route)? {
            return Ok(());
        }
        let m = &state.agent;
        if let Some(ref d) = self.direction {
            if distance(m.x - d.start.x, m.y - d.start.y) > 1e-6 {
                state.reason = Some("pose_changed".into())
            } else {
                let [x, y] = d.target(env, m, &state.execution)?;
                self.target = Some(Point { x, y, z: None });
                if distance(x - m.x, y - m.y) < 1e-6 {
                    state.reason = Some("movement_blocked".into())
                } else {
                    *route = Some(vec![[x, y]])
                }
            }
        }
        Ok(())
    }
}
impl WorldActions {
    pub(crate) fn refresh_direction(
        &self,
        i: usize,
        motion: &mut WorldMotion,
        env: &WorldEnvironment,
    ) -> Result<bool> {
        let action = self.actions.get(i).ok_or_else(invalid)?;
        if action.direction.is_none() {
            return Ok(false);
        }
        let (index, m, mut e, _) = motion.activation_components(&action.agent_id)?;
        if !e.route.is_empty() {
            let p = action.target.as_ref().ok_or_else(invalid)?;
            let next = env.straight(e.pose(&m, env), e.mobility_kind(), [p.x, p.y])?;
            e.route = vec![next];
            motion.commit_stationary(index, m, e)?;
        }
        Ok(true)
    }
    pub(super) fn survey_result(
        &self,
        survey: &Survey,
        m: &Motion,
        e: &Execution,
        env: &WorldEnvironment,
        tick: u32,
    ) -> Result<std::result::Result<Value, &'static str>> {
        let origin = [m.x, m.y];
        let blocks = env.travel_obstacles("ground")?;
        let passable = |p| env.survey_passable(&blocks, origin, p);
        match survey {
            Survey::TerrainScan {
                bearing_deg,
                radius_m,
            } => {
                let mounted = e.pose(m, env);
                let mut points = vec![];
                for shift in [0.0, -15.0, 15.0, -30.0, 30.0] {
                    for i in 1..=(*radius_m / 2.0).ceil().min(15.0) as u32 {
                        let p @ [x, y] =
                            offset(origin, bearing_deg + shift, (i as f64 * 2.0).min(*radius_m));
                        if p.iter().any(|&v| v < 0.0 || v > env.world_size()) {
                            break;
                        }
                        let (height, slope) = env.survey_surface(x, y);
                        if !env.survey_visible(
                            mounted,
                            Pose {
                                x,
                                y,
                                z: height + 0.05,
                            },
                        ) {
                            break;
                        }
                        points.push(json!({"position":p,"elevationM":height,"slopeDeg":slope,"traversable":passable(p)?}));
                    }
                }
                Ok(Ok(
                    json!({"kind":"terrain_scan","origin":origin,"observedTick":tick,"points":points}),
                ))
            }
            Survey::MarkAccessPoint {
                scan_request_id,
                point_index,
            } => {
                let point = self.lookup(&m.id, scan_request_id).and_then(|i| {
                    let source = &self.actions[i];
                    if source.status != Status::Completed {
                        return None;
                    }
                    let Some(ScanResult::Extra(result)) = &source.result else {
                        return None;
                    };
                    result["points"]
                        .get(*point_index)
                        .filter(|v| v["traversable"] == true)
                });
                let Some(point) = point else {
                    return Ok(Err("survey_point_unavailable"));
                };
                let p: [f64; 2] =
                    serde_json::from_value(point["position"].clone()).map_err(|_| invalid())?;
                if distance(m.x - p[0], m.y - p[1]) > env.sensor_radius(e).min(30.0) + 1e-8 {
                    return Ok(Err("survey_point_out_of_range"));
                }
                if !passable(p)? {
                    return Ok(Err("survey_point_blocked"));
                }
                Ok(Ok(
                    json!({"kind":"access_point","position":p,"elevationM":point["elevationM"],"observedTick":tick}),
                ))
            }
        }
    }
}
use crate::world_tasks::operation::Operation;
impl WorldActions {
    pub(crate) fn maintenance_pending(&self, agent: &str, task: &str, events: &[Value]) -> bool {
        self.actions.iter().any(|a| {
            a.kind == Kind::WorkTask
                && a.agent_id == agent
                && a.task_id.as_deref() == Some(task)
                && !a.status.terminal()
                && events.iter().any(|e| {
                    e["kind"] == "maintenance_command_submitted"
                        && e["agentId"] == agent
                        && e["requestId"] == a.request_id
                })
        })
    }
    pub(crate) fn active_operation(&self, task: &str) -> Option<(usize, Operation, String)> {
        self.actions.iter().enumerate().find_map(|(i, a)| {
            if a.kind == Kind::WorkTask
                && a.status == Status::Accepted
                && a.task_id.as_deref() == Some(task)
            {
                return Some((i, a.operation?, a.request_id.clone()));
            }
            None
        })
    }
    pub(crate) fn progress_operation(&mut self, i: usize) -> Result<u32> {
        let a = self.actions.get_mut(i).ok_or_else(invalid)?;
        let progress = a.progress.as_mut().ok_or_else(invalid)?;
        *progress += 1;
        Ok(*progress)
    }
    pub(crate) fn complete_operation(&mut self, i: usize, now: u32, result: Value) -> Result<()> {
        let a = self.actions.get_mut(i).ok_or_else(invalid)?;
        if a.status != Status::Accepted || a.operation.is_none() {
            return Err(invalid());
        }
        a.result = Some(ScanResult::Extra(result));
        a.updated_tick = Some(now);
        a.status = Status::Completed;
        if !a.valid(now, self.world_size) {
            return Err(invalid());
        }
        self.last_tick = now;
        Ok(())
    }
    pub(crate) fn waiting_for_samples(&self, now: u32, events: &[Value]) -> bool {
        for a in &self.actions {
            if a.status != Status::Completed || a.operation != Some(Operation::CollectSample) {
                continue;
            }
            let mut pending = 0_i32;
            let mut delivered = false;
            for event in events {
                if event["agentId"] != a.agent_id
                    || event["taskId"].as_str() != a.task_id.as_deref()
                {
                    continue;
                }
                match event["kind"].as_str() {
                    Some("sample_report_sent") => pending += 1,
                    Some("sample_report_delivered") => {
                        pending -= 1;
                        delivered = true
                    }
                    Some("sample_report_failed") => pending -= 1,
                    _ => {}
                }
            }
            if pending > 0 || !delivered && now.saturating_sub(a.updated_tick.unwrap_or(0)) < 120 {
                return true;
            }
        }
        false
    }
}
