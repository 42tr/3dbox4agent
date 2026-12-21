//! Fixed-step flight control and gate judging. A frame is stored as a compact
//! state, with presentation fields computed only for the requested view.
use super::{
    course::Course,
    geometry::{capsule, UP, V, ZERO},
};
use crate::common::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::VecDeque, sync::Arc};
use Status::*;

pub const DT: f64 = 0.05;
const GRAVITY: f64 = 9.80665;
const DRAG: f64 = 0.18;
const SUBSTEPS: usize = 5;
fn profile() -> Value {
    json!({"id":"multirotor-dynamics-v1","massKg":1,"gravity":GRAVITY,"dragPerSecond":DRAG,"thrustTimeConstant":0.08,
        "attitudeFrequency":8,"attitudeDamping":1,"maxTiltRadians":0.6,"maxThrustNewtons":20,"substeps":SUBSTEPS})
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    #[default]
    Ready,
    Countdown,
    Running,
    Paused,
    Completed,
    Failed,
}
impl Status {
    pub fn moving(self) -> bool {
        matches!(self, Countdown | Running)
    }
    pub fn terminal(self) -> bool {
        matches!(self, Completed | Failed)
    }
}
#[derive(Default, Clone, Copy, Deserialize)]
struct Input {
    forward: f64,
    right: f64,
    up: f64,
    yaw: f64,
    slow: bool,
}
impl Input {
    fn wish(self, f: V, right: V, speed: f64) -> V {
        let v = f * self.forward + right * self.right + UP * self.up;
        v * (speed * if self.slow { 0.25 } else { 1. } / 1.0_f64.max(v.length()))
    }
    fn target(v: V, yaw: f64, scale: f64) -> Self {
        let (f, right) = axes(yaw);
        Self {
            forward: v.dot(f) / scale,
            right: v.dot(right) / scale,
            up: v[1] / scale,
            ..Default::default()
        }
    }
}
#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attitude {
    pub roll: f64,
    pub pitch: f64,
    yaw: f64,
    roll_rate: f64,
    pitch_rate: f64,
    yaw_rate: f64,
    thrust: f64,
}
impl Attitude {
    pub fn up(&self, f: V, right: V) -> V {
        (UP * (self.roll.cos() * self.pitch.cos())
            + (right * self.roll.sin() + f * self.pitch.sin()))
        .unit()
    }
}
pub fn axes(yaw: f64) -> (V, V) {
    let (s, c) = yaw.sin_cos();
    (V([s, 0., -c]), V([c, 0., s]))
}
#[derive(Default, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub revision: u64,
    pub status: Status,
    pub episode: u64,
    pub tick: u64,
    active_ticks: u64,
    countdown: f64,
    pub position: V,
    velocity: V,
    pub yaw: f64,
    pub next: usize,
    collisions: u64,
    misses: u64,
    wrong_direction: u64,
    wrong_order: u64,
    pub baseline: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    resume_status: Option<Status>,
    #[serde(skip_serializing_if = "Option::is_none")]
    navigation_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attitude: Option<Attitude>,
}
impl State {
    pub fn elapsed(&self) -> f64 {
        self.active_ticks as f64 / 20.
    }
    fn snapshot(&self, c: &Course) -> Value {
        let mut v = json!(self);
        let mut gate = Value::Null;
        if let Some(&i) = c.sequence.get(self.next) {
            let g = &c.gates[i];
            gate = json!({"id":g.id,"name":g.name,"center":g.center,"normal":g.normal})
        } else if let Some(f) = c.finish.as_ref().filter(|_| self.status != Completed) {
            gate = json!({"id":"finish","name":"终点","center":f.center,"normal":[0,0,-1]})
        }
        if !gate.is_null() {
            let center: V = serde_json::from_value(gate["center"].clone()).unwrap();
            gate["distance"] = (center - self.position).length().into();
            gate["heightError"] = (center[1] - self.position[1]).into();
        }
        extend(
            &mut v,
            json!({"elapsed":self.elapsed(),"speed":self.velocity.length(),"progress":c.sequence.len(),"nextGate":gate}),
        );
        v
    }
    fn valid(&self, c: &Course) -> bool {
        self.episode >= 1
            && self.episode < (1 << 53)
            && self.revision < (1 << 53)
            && self.active_ticks <= 4800
            && self.tick <= 5000
            && self.next <= c.sequence.len()
            && self
                .position
                .0
                .iter()
                .chain(&self.velocity.0)
                .all(|n| n.abs() < 10000.)
            && [
                self.collisions,
                self.misses,
                self.wrong_direction,
                self.wrong_order,
            ]
            .iter()
            .all(|v| *v <= 10000)
            && self.resume_status.is_none_or(Status::moving)
            && self.navigation_index.is_none_or(|n| n <= 10000)
            && self.attitude.is_none_or(|a| {
                [
                    a.roll,
                    a.pitch,
                    a.yaw,
                    a.roll_rate,
                    a.pitch_rate,
                    a.yaw_rate,
                    a.thrust,
                ]
                .iter()
                .all(|n| n.abs() <= 100.)
            })
    }
}
pub struct Flight {
    pub course: Arc<Course>,
    pub state: State,
    pub frames: Vec<State>,
    pub events: Vec<Value>,
    pub commands: Vec<Value>,
    input: Input,
    control_at: Option<u64>,
    pending: Vec<usize>,
    contact: Option<String>,
    gate: Option<usize>,
    approach: bool,
    exit: Option<V>,
    pub stats: Value,
    pub sensor_cache: VecDeque<Value>,
}
impl Flight {
    pub fn new(course: Arc<Course>) -> Self {
        let state = State {
            episode: 1,
            countdown: course.countdown,
            position: course.spawn,
            yaw: course.yaw,
            ..Default::default()
        };
        Self {
            course,
            state,
            frames: vec![state],
            events: vec![],
            commands: vec![],
            input: Input::default(),
            control_at: None,
            pending: vec![],
            contact: None,
            gate: None,
            approach: false,
            exit: None,
            stats: Value::Null,
            sensor_cache: VecDeque::new(),
        }
    }
    pub fn snapshot(&self) -> Value {
        self.state.snapshot(&self.course)
    }
    pub fn truth(&self) -> Value {
        let mut v = self.snapshot();
        let p = self.state.position;
        let (f, r) = axes(self.state.yaw);
        let ray = |direction| {
            self.course
                .geometry
                .sweep(p, p + direction * 50., 0.)
                .map_or(50., |h| (h.t * 50. * 1000.).round() / 1000.)
        };
        v["clearance"] = json!({"forward":ray(f),"back":ray(f*(-1.)),"right":ray(r),"left":ray(r*(-1.)),"up":ray(UP),"down":ray(UP*(-1.))});
        v
    }
    fn event(&mut self, kind: &str, fields: Value) {
        if self.events.len() >= 2000 {
            return;
        }
        let mut v =
            json!({"tick":self.state.tick,"time":self.state.active_ticks as f64*DT,"type":kind});
        extend(&mut v, fields);
        self.events.push(v)
    }
    pub fn command(&mut self, cmd: Value) -> Api<()> {
        let state = &mut self.state;
        let kind = s(&cmd["type"]);
        match kind {
            "start" if state.status == Ready => state.status = Countdown,
            "pause" if state.status.moving() => {
                state.resume_status = Some(state.status);
                state.status = Paused;
                self.input = Input::default();
                state.velocity = ZERO
            }
            "resume" if state.status == Paused => {
                state.status = state.resume_status.take().unwrap_or(Running)
            }
            "reset" => {
                let episode = state.episode + 1;
                *self = Self::new(self.course.clone());
                self.state.episode = episode;
                self.frames[0] = self.state;
                return Ok(());
            }
            "hover" => {
                self.input = Input::default();
                state.velocity = ZERO;
                state.baseline = false
            }
            "baseline" if matches!(state.status, Ready | Running | Paused) => {
                state.baseline = cmd["enabled"] == true;
                self.input = Input::default();
                state.velocity = ZERO
            }
            "control" if state.status == Running => {
                let input: Input = serde_json::from_value(cmd["input"].clone())
                    .map_err(|_| bad("invalid_control"))?;
                if [input.forward, input.right, input.up, input.yaw]
                    .iter()
                    .any(|v| v.abs() > 1.)
                {
                    return Err(bad("invalid_control"));
                }
                self.input = input;
                state.baseline = false;
                self.control_at = Some(state.tick)
            }
            "start" | "pause" | "resume" | "baseline" | "control" => {
                return Err(conflict("state_conflict"))
            }
            _ => return Err(bad("unknown_command")),
        }
        self.state.revision += 1;
        if kind != "control" {
            self.event(
                kind,
                if kind == "baseline" {
                    json!({"enabled":self.state.baseline})
                } else {
                    Value::Null
                },
            )
        }
        if self.commands.len() < 10000 {
            let mut action = json!({"tick":self.state.tick});
            extend(&mut action, cmd);
            self.commands.push(action)
        }
        Ok(())
    }
    fn baseline(&mut self) -> Api<Input> {
        let c = &self.course;
        let state = &mut self.state;
        let p = state.position;
        let target = if c.planned {
            let route = &c.plan().points;
            if route.is_empty() {
                return Err(conflict("route_unavailable"));
            }
            let mut i = state.navigation_index.unwrap_or(0).min(route.len() - 1);
            while i + 1 < route.len() && (route[i] - p).length() < 0.12 {
                i += 1
            }
            state.navigation_index = Some(i);
            route[i]
        } else if let Some(&i) = c.sequence.get(state.next) {
            let gate = &c.gates[i];
            if self.gate != Some(i) {
                self.gate = Some(i);
                self.approach = false
            }
            let approach = gate.center - gate.normal * 2.;
            if (approach - p).length() < 0.25 {
                self.approach = true
            }
            if self.exit.is_some_and(|v| (v - p).length() < 0.25) {
                self.exit = None
            }
            self.exit.unwrap_or(if self.approach {
                gate.center + gate.normal * 1.5
            } else {
                approach
            })
        } else {
            let dest = self
                .exit
                .or_else(|| c.finish.as_ref().map(|f| f.center))
                .unwrap_or(p);
            if !c.dynamics && self.exit.is_some() && (dest - p).length() < 0.25 {
                self.exit = None
            }
            dest
        };
        let speed = c.drone.max_speed;
        if c.dynamics || c.planned {
            let v = (target - p) * 0.9;
            Ok(Input::target(
                v,
                state.yaw,
                (v.length() / 1.6).max(1.) * speed,
            ))
        } else {
            let v = (target - p) * 0.8;
            let scale = (v.length() / 1.8).max(1.);
            if state.next == c.sequence.len() {
                Ok(Input::target(v, state.yaw, scale * speed))
            } else {
                Ok(Input::target(v * (1. / scale), state.yaw, speed))
            }
        }
    }
    fn judge(&mut self, a: V, b: V) {
        let c = self.course.clone();
        let r = c.drone.radius;
        #[derive(PartialEq, PartialOrd, Eq, Ord)]
        enum Crossing {
            Enter,
            Reverse,
            Clear,
        }
        use Crossing::*;
        let mut crossings = Vec::new();
        for (i, g) in c.gates.iter().enumerate() {
            let Some(index) = c.sequence.iter().position(|&j| j == i) else {
                continue;
            };
            if index < self.state.next {
                continue;
            }
            let x = (a - g.center).dot(g.normal);
            let y = (b - g.center).dot(g.normal);
            let clear = r + g.thickness / 2.;
            if x < 0. && y >= 0. {
                crossings.push((-x / (y - x), Enter, i, index))
            }
            if x > 0. && y <= 0. {
                crossings.push((x / (x - y), Reverse, i, index))
            }
            if y > x && x < clear && y >= clear {
                crossings.push(((clear - x) / (y - x), Clear, i, index))
            }
        }
        crossings.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        for (t, kind, i, index) in crossings {
            if index < self.state.next {
                continue;
            }
            let g = &c.gates[i];
            let fits = g.clear(a.lerp(b, t), r);
            match kind {
                Enter if fits && index == self.state.next => {
                    if !self.pending.contains(&i) {
                        self.pending.push(i)
                    }
                }
                Enter if fits => {
                    self.state.wrong_order += 1;
                    self.event("wrong_order", json!({"gateId":g.id}))
                }
                Enter if index == self.state.next => {
                    self.state.misses += 1;
                    self.event("miss", json!({"gateId":g.id}))
                }
                Reverse => {
                    self.pending.retain(|&j| j != i);
                    if fits {
                        self.state.wrong_direction += 1;
                        self.event("wrong_direction", json!({"gateId":g.id}))
                    }
                }
                Clear if index == self.state.next && self.pending.contains(&i) && fits => {
                    self.pending.retain(|&j| j != i);
                    self.state.next += 1;
                    self.event(
                        "gate_passed",
                        json!({"gateId":g.id,"index":self.state.next}),
                    );
                    if c.raw["baselinePolicy"] == "waypoints-v2" {
                        self.exit = Some(g.center + g.normal * 1.5)
                    }
                    if self.state.next == c.sequence.len() && c.finish.is_none() {
                        self.complete(false);
                        return;
                    }
                }
                _ => (),
            }
        }
        self.pending.retain(|&i| {
            let g = &c.gates[i];
            (b - g.center).dot(g.normal) >= 0.
        });
        if let Some(f) = &c.finish {
            if self.state.next == c.sequence.len()
                && capsule(a, b, f.center, f.center, f.radius - r).is_some()
            {
                self.complete(true)
            }
        }
    }
    fn complete(&mut self, finish: bool) {
        self.state.status = Completed;
        self.state.velocity = ZERO;
        if finish {
            self.event("finish_reached", Value::Null)
        }
        self.event("completed", Value::Null)
    }
    fn move_for(&mut self, dt: f64) {
        let from = self.state.position;
        let to = from + self.state.velocity * dt;
        if let Some(hit) = self
            .course
            .geometry
            .sweep(from, to, self.course.drone.radius)
        {
            self.state.position = from.lerp(
                to,
                (hit.t - 0.001 / (to - from).length().max(0.001)).max(0.),
            );
            self.state.velocity = ZERO;
            if self.contact.as_deref() != Some(hit.id) {
                self.contact = Some(hit.id.to_string());
                self.state.collisions += 1;
                self.event(
                    "collision",
                    json!({"colliderId":self.contact,"position":self.state.position}),
                )
            }
        } else {
            self.state.position = to;
            if (to - from).length() > 0.001 {
                self.contact = None
            }
        }
        self.judge(from, self.state.position)
    }
    fn dynamics(&mut self, input: Input) {
        let dt = DT / SUBSTEPS as f64;
        let c = self.course.clone();
        let drone = &c.drone;
        let (f, right) = axes(self.state.yaw);
        let wish = input.wish(f, right, drone.max_speed);
        for _ in 0..SUBSTEPS {
            let state = &mut self.state;
            if state.status != Running {
                break;
            }
            let a = state.attitude.get_or_insert(Attitude {
                yaw: state.yaw,
                thrust: GRAVITY,
                ..Default::default()
            });
            let mut acc = (wish - state.velocity) * 2.4 + state.velocity * DRAG;
            let len = acc.length();
            if len > drone.max_acceleration {
                acc = acc * (drone.max_acceleration / len)
            }
            let force = acc + UP * GRAVITY;
            let target = |axis: V| force.dot(axis).atan2(force[1]).clamp(-0.6, 0.6);
            for (angle, goal, rate) in [
                (&mut a.roll, target(right), &mut a.roll_rate),
                (&mut a.pitch, target(f), &mut a.pitch_rate),
            ] {
                *rate += (64. * (goal - *angle) - 16. * *rate) * dt;
                *angle += *rate * dt;
            }
            a.yaw_rate += (input.yaw * drone.max_yaw_rate - a.yaw_rate) * (dt / 0.12).min(1.);
            state.yaw += a.yaw_rate * dt;
            a.yaw = state.yaw;
            a.thrust += (force.length().min(20.) - a.thrust) * (dt / 0.08).min(1.);
            let acceleration = a.up(f, right) * a.thrust - UP * GRAVITY - state.velocity * DRAG;
            state.velocity = state.velocity + acceleration * dt;
            let speed = state.velocity.length();
            if speed > drone.max_speed {
                state.velocity = state.velocity * (drone.max_speed / speed)
            }
            self.move_for(dt)
        }
    }
    pub fn step(&mut self) -> Api<()> {
        if !self.state.status.moving() {
            return Ok(());
        }
        self.state.tick += 1;
        self.state.revision += 1;
        if self.state.status == Countdown {
            self.state.countdown = (self.course.countdown - self.state.tick as f64 * DT).max(0.);
            if self.state.countdown == 0. {
                self.state.position[1] = self.course.takeoff;
                self.state.status = Running;
                self.event("takeoff", Value::Null);
            }
        } else {
            self.state.active_ticks += 1;
            let input = if self.state.baseline {
                self.baseline()?
            } else if self.control_at.is_some_and(|t| self.state.tick <= t + 8) {
                self.input
            } else {
                Input::default()
            };
            if self.course.dynamics {
                self.dynamics(input)
            } else {
                self.state.yaw += input.yaw * self.course.drone.max_yaw_rate * DT;
                let (f, right) = axes(self.state.yaw);
                let wish = input.wish(f, right, self.course.drone.max_speed);
                let delta = wish - self.state.velocity;
                self.state.velocity = self.state.velocity
                    + delta
                        * (self.course.drone.max_acceleration * DT / delta.length().max(1e-12))
                            .min(1.);
                self.move_for(DT)
            }
            if self.state.status == Running
                && self.state.active_ticks as f64 * DT >= self.course.limit
            {
                self.state.status = Failed;
                self.state.velocity = ZERO;
                self.event("time_limit", Value::Null);
            }
        }
        if self.frames.len() < 6000 {
            self.frames.push(self.state)
        }
        Ok(())
    }
    pub fn baseline_test(course: Arc<Course>, trajectory: bool) -> Api<Value> {
        if course.planned && course.plan().points.is_empty() {
            return Ok(json!({"available":false,"reason":course.plan().data["reason"]}));
        }
        let mut run = Flight::new(course);
        run.command(json!({"type":"baseline","enabled":true}))?;
        run.command(json!({"type":"start"}))?;
        while run.state.status.moving() {
            run.step()?;
            let st = &run.state;
            if st.collisions + st.misses + st.wrong_direction + st.wrong_order != 0 {
                let mut v = json!({"available":false,"reason":if trajectory{"基准航线遇到障碍或未按顺序穿越，无法提供完整对比"}else{"基准航线遇到障碍或未按顺序穿越，可手动训练或调整器材顺序与位置"}});
                if !trajectory {
                    if let Some(&i) = run.course.sequence.get(st.next) {
                        v["gateId"] = run.course.gates[i].id.clone().into()
                    }
                }
                return Ok(v);
            }
        }
        if run.state.status != Completed {
            return Ok(
                json!({"available":false,"reason":if trajectory{"基准航线未在时限内完成，无法提供完整对比"}else{"基准飞行未在时限内完成，可延长时限或手动训练"}}),
            );
        }
        let mut value = json!({"available":true,"elapsed":run.state.elapsed()});
        if trajectory {
            value["frames"] = Value::Array(
                run.frames
                    .iter()
                    .filter(|f| matches!(f.status, Running | Completed))
                    .map(|f| json!({"elapsed":f.elapsed(),"position":f.position}))
                    .collect(),
            )
        }
        Ok(value)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn baseline_matches_published_hall_courses() {
        for (id, duration, length) in [
            ("hall-basic-v1", 22.5, 31.2773346956686),
            ("hall-rings-v1", 33., 43.355065039603446),
            ("hall-squares-v1", 101.6, 136.39775083520607),
            ("hall-complete-v1", 125.65, 148.99441435678193),
        ] {
            let course = Course::preset(id).unwrap();
            assert!((n(&course.plan().data["length"]) - length).abs() < 1e-10);
            let result = Flight::baseline_test(course, true).unwrap();
            assert_eq!(result["available"], true, "{id}: {}", result["reason"]);
            assert_eq!(result["elapsed"], duration);
            assert_eq!(
                array(&result["frames"]).len(),
                (duration * 20.) as usize + 1
            )
        }
    }
}

struct Frames<'a>(&'a Flight);
impl Serialize for Frames<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut frames = serializer.serialize_seq(Some(self.0.frames.len()))?;
        for state in &self.0.frames {
            frames.serialize_element(&state.snapshot(&self.0.course))?
        }
        frames.end()
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint<'a> {
    config: &'a Value,
    state: &'a State,
    frames: Frames<'a>,
    events: &'a [Value],
    commands: &'a [Value],
    pending: Vec<&'a str>,
    baseline_gate: Option<&'a str>,
    baseline_approach: bool,
    baseline_exit: Option<V>,
    observation_stats: &'a Value,
}
impl Flight {
    pub fn checkpoint(&self) -> Checkpoint<'_> {
        let gate = |i: usize| self.course.gates[i].id.as_str();
        Checkpoint {
            config: &self.course.raw,
            state: &self.state,
            events: &self.events,
            commands: &self.commands,
            pending: self.pending.iter().copied().map(gate).collect(),
            frames: Frames(self),
            baseline_gate: self.gate.map(gate),
            baseline_approach: self.approach,
            baseline_exit: self.exit,
            observation_stats: &self.stats,
        }
    }
    pub fn report(&self) -> Value {
        let mut report = json!({"format":"3dbox-drone-training-report-v1","physics":self.physics(),"courseHash":self.course.digest,
            "course":self.course.raw,"result":self.snapshot(),"frames":Frames(self),"events":self.events,"commands":self.commands,
            "observationCost":self.stats});
        if self.course.dynamics {
            report["dynamicsProfile"] = profile()
        }
        if let Some(score) = self.score() {
            report["score"] = score
        }
        report
    }
    pub fn score(&self) -> Option<Value> {
        let rule = self.course.raw.get("scoring")?;
        let penalty = self.state.collisions * u(&rule["collisionPenaltySeconds"]);
        let elapsed = self.state.elapsed();
        Some(
            json!({"format":"3dbox-drone-score-v1","ruleId":rule["id"],"collisionPenaltySeconds":rule["collisionPenaltySeconds"],
            "rawSeconds":elapsed,"collisions":self.state.collisions,"penaltySeconds":penalty,"adjustedSeconds":(elapsed*100.+penalty as f64*100.).round()/100.,
            "completed":self.state.status==Completed}),
        )
    }
    pub fn physics(&self) -> &'static str {
        if self.course.dynamics {
            "multirotor-dynamics-v1"
        } else {
            "kinematic-3d-v1"
        }
    }
    pub fn mode(&self) -> &'static str {
        if self
            .commands
            .iter()
            .any(|c| c["type"] == "baseline" && c["enabled"] == true)
        {
            if self.commands.iter().any(|c| c["type"] == "control") {
                "mixed"
            } else {
                "baseline"
            }
        } else {
            "manual"
        }
    }
    pub fn restore(mut saved: Value) -> Api<Self> {
        let fail = || err(422, "invalid_training_checkpoint");
        let c = Course::presentation(&saved["config"]).map_err(|_| fail())?;
        let state: State = serde_json::from_value(saved["state"].take()).map_err(|_| fail())?;
        let frames: Vec<State> =
            serde_json::from_value(saved["frames"].take()).map_err(|_| fail())?;
        let events =
            serde_json::from_value::<Vec<Value>>(saved["events"].take()).map_err(|_| fail())?;
        let commands =
            serde_json::from_value::<Vec<Value>>(saved["commands"].take()).map_err(|_| fail())?;
        if !state.valid(&c)
            || frames.is_empty()
            || frames.len() > 6000
            || events.len() > 2000
            || commands.len() > 10000
            || frames.iter().any(|f| !f.valid(&c) || f.tick > state.tick)
            || frames.windows(2).any(|w| w[0].tick > w[1].tick)
            || events.iter().any(|e| {
                e["tick"].as_u64().is_none_or(|v| v > state.tick)
                    || e["time"]
                        .as_f64()
                        .is_none_or(|t| !(0.0..=240.).contains(&t))
                    || e["type"].as_str().is_none_or(|t| t.len() > 80)
                    || e.get("gateId")
                        .is_some_and(|id| !c.gates.iter().any(|g| g.id == s(id)))
            })
        {
            return Err(fail());
        }
        let index = |v: &Value| c.gates.iter().position(|g| g.id == s(v)).ok_or_else(fail);
        let pending = saved["pending"]
            .as_array()
            .ok_or_else(fail)?
            .iter()
            .map(index)
            .collect::<Api<Vec<_>>>()?;
        if pending.len() > c.sequence.len() || pending.iter().any(|i| !c.sequence.contains(i)) {
            return Err(fail());
        }
        let gate = if saved["baselineGate"].is_null() {
            None
        } else {
            Some(index(&saved["baselineGate"])?)
        };
        let approach = saved["baselineApproach"].as_bool().ok_or_else(fail)?;
        let exit: Option<V> =
            serde_json::from_value(saved["baselineExit"].take()).map_err(|_| fail())?;
        if exit.is_some_and(|v| v.0.iter().any(|n| n.abs() >= 10000.)) {
            return Err(fail());
        }
        Ok(Self {
            state,
            frames,
            events,
            commands,
            pending,
            gate,
            approach,
            exit,
            stats: saved["observationStats"].take(),
            ..Self::new(c)
        })
    }
    pub fn recover(&mut self) -> Api<()> {
        let state = &mut self.state;
        if !matches!(state.status, Running | Countdown | Paused) || self.frames.len() >= 6000 {
            return Err(err(422, "invalid_training_checkpoint"));
        }
        state.resume_status = Some(if state.status == Paused {
            state.resume_status.unwrap_or(Running)
        } else {
            state.status
        });
        state.status = Paused;
        state.velocity = ZERO;
        state.episode += 1;
        state.revision += 1;
        self.input = Input::default();
        self.control_at = None;
        self.contact = None;
        self.sensor_cache.clear();
        self.event("recovered", Value::Null);
        Ok(())
    }
}
#[cfg(test)]
mod checkpoint_tests {
    use super::*;
    #[test]
    fn flight_resume_and_judging_are_consistent() {
        let mut run = Flight::new(Course::preset("hall-basic-v1").unwrap());
        run.command(json!({"type":"baseline","enabled":true}))
            .unwrap();
        run.command(json!({"type":"start"})).unwrap();
        for _ in 0..158 {
            run.step().unwrap()
        }
        let saved = crate::unicode::decode(&encode(&run.checkpoint())).unwrap();
        let mut restored = Flight::restore(saved).unwrap();
        assert_eq!(encode(&run.snapshot()), encode(&restored.snapshot()));
        restored.recover().unwrap();
        assert_eq!(restored.state.status, Paused);
        assert_eq!(restored.state.episode, 2);
        restored.command(json!({"type":"resume"})).unwrap();
        while restored.state.status.moving() {
            restored.step().unwrap()
        }
        assert_eq!(restored.state.status, Completed);
        assert_eq!(restored.state.next, 3);
    }
}
