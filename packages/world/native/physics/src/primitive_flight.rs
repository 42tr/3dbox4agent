//! Altitude-aware kinematic moves. The submitted start is immutable until
//! activation. Thereafter the remaining path and progress are checkpointed.
use super::*;
use crate::{
    world_environment::primitive::Pose,
    world_execution::{Execution, Status as AgentStatus},
    world_motion::Motion,
};
use serde_json::{json, Value};

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Flight {
    start: Pose,
    #[serde(skip_serializing_if = "Option::is_none")]
    delta_m: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    control: Option<Control>,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<Vec<Pose>>,
}

fn default_height() -> f64 {
    8.0
}
#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Control {
    Takeoff {
        #[serde(default = "default_height")]
        height_m: f64,
    },
    Hover {
        duration_ticks: u32,
    },
    Land {
        x: f64,
        y: f64,
    },
}
impl Control {
    fn valid(self, size: f64) -> bool {
        match self {
            Self::Takeoff { height_m } => (3.0..=15.0).contains(&height_m),
            Self::Hover { duration_ticks } => (1..=60).contains(&duration_ticks),
            Self::Land { x, y } => (0.0..=size).contains(&x) && (0.0..=size).contains(&y),
        }
    }
}
pub(super) fn prepare(
    input: &Value,
    action: &mut Value,
    m: &Motion,
    e: &Execution,
    env: &WorldEnvironment,
    kinematic: bool,
) -> Result<Option<&'static str>> {
    let invalid = Some("invalid_action");
    let spatial = input["target"].get("z").is_some();
    let vertical = input.get("vertical");
    let control = input.get("flightControl");
    if !spatial && vertical.is_none() && control.is_none() {
        return Ok(None);
    }
    if input["type"] != "move" || input.get("direction").is_some() || input.get("taskId").is_some()
    {
        return Ok(invalid);
    }
    let start = e.pose(m, env);
    let mut flight = Flight {
        start,
        delta_m: None,
        control: None,
        path: None,
    };
    let target = if let Some(c) = control {
        if vertical.is_some() || input.get("target").is_some() {
            return Ok(invalid);
        }
        let Ok(c) = serde_json::from_value::<Control>(c.clone()) else {
            return Ok(invalid);
        };
        if !c.valid(env.world_size()) {
            return Ok(invalid);
        }
        flight.control = Some(c);
        if let Control::Land { x, y } = c {
            Pose { x, y, ..start }
        } else {
            start
        }
    } else if let Some(v) = vertical {
        if input.get("target").is_some() || !v.as_object().is_some_and(|o| o.len() == 1) {
            return Ok(invalid);
        }
        let Some(delta) = v["deltaM"]
            .as_f64()
            .filter(|n| (0.5..=20.0).contains(&n.abs()))
        else {
            return Ok(invalid);
        };
        flight.delta_m = Some(delta);
        Pose {
            z: start.z + delta,
            ..start
        }
    } else {
        let Ok(p) = serde_json::from_value::<Pose>(input["target"].clone()) else {
            return Ok(invalid);
        };
        if !(-8.0..=45.0).contains(&p.z)
            || p.xy().iter().any(|v| !(0.0..=env.world_size()).contains(v))
        {
            return Ok(invalid);
        }
        p
    };
    if !kinematic || e.mobility_kind() != "air" {
        return Ok(Some("flight_motion_unavailable"));
    }
    action["target"] = json!(target);
    action["flight"] = json!(flight);
    action["result"] = flight.result(start, start.distance(target));
    Ok(None)
}
impl Flight {
    fn result(&self, position: Pose, remaining: f64) -> Value {
        let mut v = json!({"position":position,"completedM":0,"remainingM":remaining});
        if let Some(Control::Hover { duration_ticks }) = self.control {
            v["heldTicks"] = 0.into();
            v["remainingTicks"] = duration_ticks.into();
        }
        v
    }
    fn plan(
        &self,
        from: Pose,
        landed: bool,
        target: &Point,
        env: &WorldEnvironment,
    ) -> std::result::Result<(Pose, Vec<Pose>), &'static str> {
        let map = env.flight_map();
        if let Some(Control::Takeoff { height_m }) = self.control {
            if !landed && map.valid(from) {
                return Err("already_airborne");
            }
            let to = Pose {
                z: env.elevation(from.x, from.y) + height_m,
                ..from
            };
            if !map.landing_column(from, to) {
                return Err("takeoff_site_unavailable");
            }
            return Ok((to, vec![to]));
        }
        if landed {
            return Err("takeoff_required");
        }
        match self.control {
            Some(Control::Hover { .. }) => Ok((from, vec![])),
            Some(Control::Land { x, y }) => {
                let to = map.landing_point(x, y).ok_or("landing_site_unavailable")?;
                if from.xy() == to.xy() {
                    if !map.landing_column(from, to) {
                        return Err("landing_site_unavailable");
                    }
                    return Ok((to, vec![to]));
                }
                if !map.valid(from) {
                    return Err("takeoff_required");
                }
                let approach = Pose {
                    x,
                    y,
                    z: env.elevation(x, y) + 3.0,
                };
                if !map.landing_column(approach, to) {
                    return Err("landing_site_unavailable");
                }
                let mut path = map.plan(from, approach).ok_or("unreachable_target")?;
                path.push(to);
                Ok((to, path))
            }
            None => {
                if !map.valid(from) {
                    return Err("takeoff_required");
                }
                if self.delta_m.is_some() && from.distance(self.start) > 1e-6 {
                    return Err("pose_changed");
                }
                let to = Pose {
                    x: target.x,
                    y: target.y,
                    z: target.z.ok_or("invalid_action")?,
                };
                if !map.valid(to) {
                    return Err("flight_height_limit");
                }
                Ok((to, map.plan(from, to).ok_or("unreachable_target")?))
            }
            _ => unreachable!(),
        }
    }
}
impl Action {
    pub(super) fn is_landing(&self) -> bool {
        matches!(
            self.flight.as_ref().and_then(|f| f.control),
            Some(Control::Land { .. })
        )
    }
    pub(super) fn prepare_air_motion(
        &mut self,
        state: &mut ActivationState,
        env: &WorldEnvironment,
        route: &mut Option<Vec<[f64; 2]>>,
    ) -> Result<bool> {
        let e = &state.execution;
        let from = e.pose(&state.agent, env);
        let landed = e.landed == Some(true);
        if let Some(f) = &mut self.flight {
            match f.plan(from, landed, self.target.as_ref().ok_or_else(invalid)?, env) {
                Err(reason) => state.reason = Some(reason.into()),
                Ok((to, path)) => {
                    let mut remaining = 0.0;
                    let mut previous = from;
                    for &p in &path {
                        remaining += previous.distance(p);
                        previous = p
                    }
                    f.start = from;
                    f.path = Some(path);
                    self.target = Some(Point {
                        x: to.x,
                        y: to.y,
                        z: Some(to.z),
                    });
                    self.result = Some(ScanResult::Extra(f.result(from, remaining)));
                    *route = Some(vec![]);
                }
            }
            return Ok(true);
        }
        if self.kind == Kind::Charge && landed {
            if env.flight_map().near_station(from)? {
                *route = Some(vec![])
            } else {
                state.reason = Some("takeoff_required".into())
            }
            return Ok(true);
        }
        if self.kind == Kind::Move {
            let map = env.flight_map();
            if landed || !map.valid(from) {
                state.reason = Some("takeoff_required".into());
                return Ok(true);
            }
            if self.direction.is_none() && e.flight_z.is_some() {
                let goal = self.target.as_ref().ok_or_else(invalid)?;
                *route = map
                    .horizontal(
                        from,
                        Pose {
                            x: goal.x,
                            y: goal.y,
                            ..from
                        },
                    )
                    .map(|path| path.into_iter().map(Pose::xy).collect());
            }
        }
        Ok(false)
    }
}

enum Outcome {
    Moving,
    Complete,
    Failed(&'static str),
}
impl WorldActions {
    // Called in stable agent order. A subsequent agent sees the committed pose
    // of the previous one, including partial vertical movement and collisions.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn advance_flight(
        &mut self,
        i: usize,
        now: u32,
        motion: &mut WorldMotion,
        env: &WorldEnvironment,
        resources: &mut WorldResources,
        tasks: &mut WorldTasks,
        control: &mut WorldControl,
        ledger: &mut WorldLedger,
    ) -> Result<bool> {
        let current = self.actions.get(i).ok_or_else(invalid)?;
        let Some(mut flight) = current.flight.clone() else {
            return Ok(false);
        };
        let (index, mut m, mut e, _) = motion.activation_components(&current.agent_id)?;
        let Some(ScanResult::Extra(mut result)) = current.result.clone() else {
            return Err(invalid());
        };
        let from = e.pose(&m, env);
        let path = flight.path.as_mut().ok_or_else(invalid)?;
        let resume = current.resume_task_id.clone();
        let mut start = || -> Result<()> {
            if let Some(id) = &resume {
                tasks.start_events(
                    id.clone(),
                    now as f64,
                    motion,
                    env,
                    resources,
                    self,
                    control,
                    ledger,
                )?;
            }
            Ok(())
        };
        let status = if let Some(Control::Hover { duration_ticks }) = flight.control {
            let energy = m.battery.min(e.work_energy_per_tick.unwrap_or(0.08));
            if !e.thermal_work(energy)? {
                motion.commit_stationary(index, m, e)?;
                return Ok(true);
            }
            start()?;
            e.thermal_spend(energy)?;
            m.battery -= energy;
            let held = result["heldTicks"].as_u64().ok_or_else(invalid)? + 1;
            let remaining = (duration_ticks as u64)
                .checked_sub(held)
                .ok_or_else(invalid)?;
            if m.battery > 1e-9 {
                result["heldTicks"] = held.into();
                result["remainingTicks"] = remaining.into()
            }
            if remaining == 0 {
                Outcome::Complete
            } else {
                Outcome::Moving
            }
        } else {
            let goal = *path.first().ok_or_else(invalid)?;
            let distance = from.distance(goal);
            if distance < 1e-8 {
                if path.len() == 1 {
                    Outcome::Complete
                } else {
                    path.remove(0);
                    Outcome::Moving
                }
            } else {
                let dz = (goal.z - from.z).abs();
                let speed = if dz > 0.0 {
                    e.speed.min(2.0 * distance / dz)
                } else {
                    e.speed
                };
                let rate = e.move_energy_per_unit.unwrap_or(0.045);
                let limit = e.thermal_move_limit(rate, 1e-6)?;
                if limit <= 1e-6 {
                    e.thermal_protect("heat_budget")?;
                    motion.commit_stationary(index, m, e)?;
                    return Ok(true);
                }
                let budget = speed.min(m.battery / rate).min(limit).min(distance);
                let wanted = if budget == distance {
                    goal
                } else {
                    from.along(goal, budget / distance)
                };
                let map = env.flight_map();
                let column = matches!(flight.control, Some(Control::Takeoff { .. }))
                    || current.is_landing() && path.len() == 1;
                let clear = if column {
                    map.landing_column(from, wanted)
                } else {
                    map.clear(from, wanted)
                };
                if !clear {
                    Outcome::Failed("movement_blocked")
                } else {
                    start()?;
                    let fraction = motion
                        .lifecycle_agents()?
                        .into_iter()
                        .filter(|(_, a, _)| a.id != m.id)
                        .map(|(_, a, other)| from.body_fraction(wanted, other.pose(&a, env)))
                        .fold(1.0, f64::min);
                    let to = if fraction == 1.0 {
                        wanted
                    } else {
                        from.along(wanted, fraction)
                    };
                    let moved = from.distance(to);
                    if moved > 0.0 {
                        if control.monitors_risks() && from.xy() != to.xy() {
                            for (id, rect) in &env.route_map(index, &m.id, now as u64)?.risks {
                                if !crate::world_route::contains(from.xy(), *rect)
                                    && crate::world_route::intersects(
                                        from.xy(),
                                        [to.x - m.x, to.y - m.y],
                                        *rect,
                                    )
                                {
                                    control.task_event(ledger,json!({"kind":"risk_zone_entered","agentId":m.id,"zoneId":id,"message":format!("{} 进入风险区域「{}」",e.name,env.route_risk_name(id)?),"type":"warning"}))?;
                                }
                            }
                        }
                        let energy = m.battery.min(moved * rate);
                        e.thermal_spend(energy)?;
                        e.flight_z = Some(to.z);
                        if matches!(flight.control, Some(Control::Takeoff { .. })) {
                            e.landed = None
                        }
                        m.x = to.x;
                        m.y = to.y;
                        m.battery = (m.battery - energy).max(0.0);
                        m.distance += moved;
                    }
                    if fraction == 1.0 && budget == distance {
                        path.remove(0);
                    }
                    let remaining = if path.is_empty() {
                        0.0
                    } else {
                        (result["remainingM"].as_f64().ok_or_else(invalid)? - moved).max(0.0)
                    };
                    let completed = result["completedM"].as_f64().ok_or_else(invalid)? + moved;
                    result = json!({"position":to,"completedM":completed,"remainingM":remaining});
                    if fraction < 1.0 {
                        Outcome::Failed("collision_blocked")
                    } else if path.is_empty() {
                        Outcome::Complete
                    } else {
                        Outcome::Moving
                    }
                }
            }
        };
        let action = &mut self.actions[i];
        action.flight = Some(flight);
        action.result = Some(ScanResult::Extra(result));
        self.last_tick = now;
        if m.battery <= 1e-9 {
            m.battery = 0.0;
            motion.commit_stationary(index, m, e)?;
            self.settle_travel_events(
                i as f64, now as f64, motion, env, resources, tasks, control, ledger,
            )?;
            return Ok(true);
        }
        if !matches!(status, Outcome::Moving) {
            if let Outcome::Failed(reason) = status {
                if reason == "collision_blocked" {
                    control.task_event(ledger,json!({"kind":"collision_contact","agentId":m.id,"message":format!("{} 飞行遇到障碍",e.name),"type":"warning"}))?;
                }
                action.status = Status::Failed;
                action.reason = Some(reason.into());
            } else {
                if action.is_landing() {
                    e.landed = Some(true)
                }
                action.status = Status::Completed;
            }
            e.status = if resume.is_some() {
                AgentStatus::Assigned
            } else {
                AgentStatus::Idle
            };
            e.route.clear();
            action.updated_tick = Some(now);
            control.task_event(
                ledger,
                Self::lifecycle_action_fact(action, &e.name, action.status)?,
            )?;
        }
        motion.commit_stationary(index, m, e)?;
        Ok(true)
    }
}
