//! Deterministic, single-pass control flow for tasks. A closed branch never
//! assigns its tasks or fabricates work, deliveries, or resource consumption.
use crate::error::{Error, Result};
use crate::world_tasks::{Status, Task};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

pub(crate) fn invalid() -> Error {
    Error::from_reason("invalid task flow")
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    version: u8,
    nodes: Vec<Node>,
    links: Vec<Link>,
}
#[derive(Clone, Deserialize)]
struct Node {
    id: String,
    name: String,
    #[serde(flatten)]
    action: Action,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, tag = "type", rename_all = "lowercase")]
enum Action {
    Branch {
        r#match: Mode,
        conditions: Vec<Condition>,
    },
    Wait {
        r#match: Mode,
        conditions: Vec<Condition>,
        timeout: u32,
    },
    Delay {
        steps: u32,
    },
    Join {
        r#match: Mode,
    },
}
#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    All,
    Any,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Link {
    from: String,
    to: String,
    port: Outcome,
}
#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Outcome {
    Yes,
    No,
    Out,
    Skipped,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Op {
    Lt,
    Lte,
    Gt,
    Gte,
    Eq,
}
impl Op {
    fn test(&self, a: f64, b: f64) -> bool {
        match self {
            Self::Lt => a < b,
            Self::Lte => a <= b,
            Self::Gt => a > b,
            Self::Gte => a >= b,
            Self::Eq => a == b,
        }
    }
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "lowercase")]
enum DeviceState {
    Idle,
    Busy,
    Disabled,
    Online,
}
#[derive(Clone, Deserialize)]
#[serde(
    deny_unknown_fields,
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum Condition {
    Tick {
        op: Op,
        value: u32,
    },
    Completed {
        op: Op,
        value: u32,
    },
    Available {
        op: Op,
        value: u32,
    },
    Disabled {
        op: Op,
        value: u32,
    },
    Battery {
        agent_id: String,
        op: Op,
        value: f64,
    },
    Device {
        agent_id: String,
        state: DeviceState,
    },
    Near {
        agent_id: String,
        x: f64,
        z: f64,
        radius: f64,
    },
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Device {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub battery: f64,
    pub disabled: bool,
    pub idle: bool,
}
impl Condition {
    fn valid(&self, agents: &HashSet<String>, size: f64) -> bool {
        match self {
            Self::Tick { value, .. } => *value <= 10_000_000,
            Self::Completed { value, .. }
            | Self::Available { value, .. }
            | Self::Disabled { value, .. } => *value <= 100,
            Self::Battery {
                agent_id, value, ..
            } => agents.contains(agent_id) && (0.0..=100.0).contains(value),
            Self::Device { agent_id, .. } => agents.contains(agent_id),
            Self::Near {
                agent_id,
                x,
                z,
                radius,
            } => {
                agents.contains(agent_id)
                    && (0.0..=size).contains(x)
                    && (0.0..=size).contains(z)
                    && *radius > 0.0
                    && *radius <= size * 2.0
            }
        }
    }
    fn sample(&self, tick: u32, devices: &[Device], completed: usize) -> (bool, serde_json::Value) {
        use serde_json::json;
        let get = |id: &str| devices.iter().find(|a| a.id == id);
        let compare = |op: &Op, reading: f64, value: f64| (op.test(reading, value), json!(reading));
        match self {
            Self::Tick { op, value } => Some(compare(op, tick as f64, *value as f64)),
            Self::Completed { op, value } => Some(compare(op, completed as f64, *value as f64)),
            Self::Available { op, value } => Some(compare(
                op,
                devices
                    .iter()
                    .filter(|a| !a.disabled && a.idle && a.battery > 5.0)
                    .count() as f64,
                *value as f64,
            )),
            Self::Disabled { op, value } => Some(compare(
                op,
                devices.iter().filter(|a| a.disabled).count() as f64,
                *value as f64,
            )),
            Self::Battery {
                agent_id,
                op,
                value,
            } => get(agent_id).map(|a| compare(op, a.battery, *value)),
            Self::Device { agent_id, state } => get(agent_id).map(|a| {
                let yes = match state {
                    DeviceState::Idle => !a.disabled && a.idle,
                    DeviceState::Busy => !a.disabled && !a.idle,
                    DeviceState::Disabled => a.disabled,
                    DeviceState::Online => !a.disabled,
                };
                (
                    yes,
                    json!(if a.disabled {
                        "disabled"
                    } else if a.idle {
                        "idle"
                    } else {
                        "busy"
                    }),
                )
            }),
            Self::Near {
                agent_id,
                x,
                z,
                radius,
            } => get(agent_id).map(|a| {
                let distance = ((a.x - x).powi(2) + (a.y - z).powi(2)).sqrt();
                (distance <= *radius, json!(distance))
            }),
        }
        .unwrap_or((false, serde_json::Value::Null))
    }
}
impl Action {
    fn split(&self) -> bool {
        matches!(self, Self::Branch { .. } | Self::Wait { .. })
    }
    fn valid(&self, agents: &HashSet<String>, size: f64) -> bool {
        let steps = |n: &u32| (1..=10000).contains(n);
        match self {
            Self::Delay { steps: n } => steps(n),
            Self::Join { .. } => true,
            Self::Wait { timeout, .. } if !steps(timeout) => false,
            Self::Branch { conditions, .. } | Self::Wait { conditions, .. } => {
                (1..=16).contains(&conditions.len())
                    && conditions.iter().all(|c| c.valid(agents, size))
            }
        }
    }
}

#[derive(Clone)]
struct Vertex {
    id: String,
    action: Option<Action>,
    inputs: Vec<(usize, Outcome)>,
}
#[derive(Clone)]
struct Program {
    vertices: Vec<Vertex>,
    index: HashMap<String, usize>,
    order: Vec<usize>,
}
impl Program {
    fn compile<'a>(
        raw: &serde_json::Value,
        tasks: impl Iterator<Item = (&'a str, &'a [String])>,
        agents: &HashSet<String>,
        size: f64,
    ) -> Result<Self> {
        let plan: Plan = serde_json::from_value(raw.clone()).map_err(|_| invalid())?;
        if plan.version != 1 || !(1..=100).contains(&plan.nodes.len()) || plan.links.len() > 500 {
            return Err(invalid());
        }
        let mut vertices = Vec::new();
        let mut edges = Vec::new();
        for (id, parents) in tasks {
            vertices.push(Vertex {
                id: id.into(),
                action: None,
                inputs: vec![],
            });
            edges.extend(parents.iter().map(|from| Link {
                from: from.clone(),
                port: Outcome::Out,
                to: id.into(),
            }));
        }
        let direct = edges.len();
        for Node { id, name, action } in plan.nodes {
            if !crate::bounded_token(&id, 64)
                || matches!(id.as_str(), "__proto__" | "prototype" | "constructor")
                || name.trim().is_empty()
                || name.encode_utf16().count() > 100
                || !action.valid(agents, size)
            {
                return Err(invalid());
            }
            vertices.push(Vertex {
                id,
                action: Some(action),
                inputs: vec![],
            });
        }
        let index: HashMap<String, usize> = vertices
            .iter()
            .enumerate()
            .map(|(i, v)| (v.id.clone(), i))
            .collect();
        if index.len() != vertices.len() {
            return Err(invalid());
        }
        let mut outgoing = vec![Vec::new(); vertices.len()];
        let mut pairs = HashSet::new();
        for (i, edge) in edges.into_iter().chain(plan.links).enumerate() {
            let from = *index.get(&edge.from).ok_or_else(invalid)?;
            let to = *index.get(&edge.to).ok_or_else(invalid)?;
            if i >= direct
                && (vertices[from].action.is_none() && vertices[to].action.is_none()
                    || !pairs.insert((from, to)))
            {
                return Err(invalid());
            }
            if edge.port == Outcome::Skipped
                || vertices[from].action.as_ref().is_some_and(Action::split)
                    != (edge.port != Outcome::Out)
            {
                return Err(invalid());
            }
            outgoing[from].push(to);
            vertices[to].inputs.push((from, edge.port));
        }
        let mut remaining = Vec::new();
        let mut order = Vec::new();
        for (i, v) in vertices.iter().enumerate() {
            if v.action.is_some() && outgoing[i].is_empty()
                || matches!(v.action, Some(Action::Join { .. })) && v.inputs.len() < 2
            {
                return Err(invalid());
            }
            remaining.push(v.inputs.len());
            if v.inputs.is_empty() {
                order.push(i)
            }
        }
        let mut next = 0;
        while next < order.len() {
            for &child in &outgoing[order[next]] {
                remaining[child] -= 1;
                if remaining[child] == 0 {
                    order.push(child)
                }
            }
            next += 1;
        }
        if order.len() != vertices.len() {
            return Err(invalid());
        }
        Ok(Self {
            vertices,
            index,
            order,
        })
    }
}
pub(crate) fn validate<'a>(
    raw: &serde_json::Value,
    tasks: impl Iterator<Item = (&'a str, &'a [String])>,
    agents: &HashSet<String>,
    size: f64,
) -> Result<()> {
    Program::compile(raw, tasks, agents, size).map(|_| ())
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Step {
    since: u32,
    #[serde(
        default,
        deserialize_with = "crate::present",
        skip_serializing_if = "Option::is_none"
    )]
    checks: Option<Vec<bool>>,
    #[serde(
        default,
        deserialize_with = "crate::present",
        skip_serializing_if = "Option::is_none"
    )]
    readings: Option<Vec<serde_json::Value>>,
    #[serde(
        default,
        deserialize_with = "crate::present",
        skip_serializing_if = "Option::is_none"
    )]
    outcome: Option<Outcome>,
    #[serde(
        default,
        deserialize_with = "crate::present",
        skip_serializing_if = "Option::is_none"
    )]
    at: Option<u32>,
}
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct State {
    nodes: BTreeMap<String, Step>,
    skipped: Vec<String>,
}
#[derive(Clone)]
pub(crate) struct Flow {
    // World checkpoints clone only progress. The immutable graph is shared.
    program: Arc<Program>,
    pub state: State,
}
impl Flow {
    pub fn new(
        raw: &serde_json::Value,
        state: State,
        tasks: &[Task],
        agents: &HashSet<String>,
        size: f64,
        tick: u32,
    ) -> Result<Self> {
        let program = Program::compile(
            raw,
            tasks
                .iter()
                .map(|t| (t.id.as_str(), t.depends_on.as_slice())),
            agents,
            size,
        )?;
        for (id, s) in &state.nodes {
            let v = &program.vertices[*program.index.get(id).ok_or_else(invalid)?];
            let action = v.action.as_ref().ok_or_else(invalid)?;
            if s.since == 0
                || s.since > tick
                || s.at.is_some() != s.outcome.is_some()
                || s.at.is_some_and(|at| at < s.since || at > tick)
                || s.outcome
                    .is_some_and(|o| o != Outcome::Skipped && action.split() != (o != Outcome::Out))
            {
                return Err(invalid());
            }
            let expected = match action {
                Action::Branch { conditions, .. } | Action::Wait { conditions, .. }
                    if s.outcome != Some(Outcome::Skipped) =>
                {
                    Some(conditions.len())
                }
                _ => None,
            };
            if s.checks.as_ref().map(Vec::len) != expected
                || s.readings.as_ref().map(Vec::len) != expected
            {
                return Err(invalid());
            }
        }
        if state.skipped.iter().collect::<HashSet<_>>().len() != state.skipped.len()
            || state.skipped.iter().any(|id| {
                !tasks.iter().any(|t| {
                    t.id == *id && t.status == Status::Pending && t.assignment_id.is_none()
                })
            })
        {
            return Err(invalid());
        }
        let flow = Self {
            program: Arc::new(program),
            state,
        };
        if tasks
            .iter()
            .any(|t| t.status != Status::Pending && !flow.enabled(&t.id))
        {
            return Err(invalid());
        }
        Ok(flow)
    }
    pub fn append(&mut self, t: &Task) -> Result<()> {
        if self.program.index.contains_key(&t.id) {
            return Err(invalid());
        }
        let inputs = t
            .depends_on
            .iter()
            .map(|id| (self.program.index[id], Outcome::Out))
            .collect();
        let p = Arc::make_mut(&mut self.program);
        let i = p.vertices.len();
        p.index.insert(t.id.clone(), i);
        p.vertices.push(Vertex {
            id: t.id.clone(),
            action: None,
            inputs,
        });
        p.order.push(i);
        Ok(())
    }
    pub fn has_control(&self, id: &str) -> bool {
        self.program
            .index
            .get(id)
            .is_some_and(|i| self.program.vertices[*i].action.is_some())
    }
    pub fn skipped(&self, id: &str) -> bool {
        self.state.skipped.iter().any(|s| s == id)
    }
    pub fn enabled(&self, id: &str) -> bool {
        let Some(i) = self.program.index.get(id) else {
            return false;
        };
        !self.skipped(id)
            && self.program.vertices[*i]
                .inputs
                .iter()
                .all(|(parent, port)| {
                    let v = &self.program.vertices[*parent];
                    v.action.is_none()
                        || self.state.nodes.get(&v.id).and_then(|s| s.outcome) == Some(*port)
                })
    }
    // 1 = matched, -1 = impossible, 0 = no result yet.
    fn signal(&self, v: &Vertex, tasks: &[Task]) -> i8 {
        let any = matches!(v.action, Some(Action::Join { r#match: Mode::Any }));
        let mut pending = false;
        for &(parent, port) in &v.inputs {
            let p = &self.program.vertices[parent];
            let accepted = if let Some(result) = self.state.nodes.get(&p.id).and_then(|s| s.outcome)
            {
                result == port
            } else if self.skipped(&p.id) {
                false
            } else if tasks
                .iter()
                .any(|t| t.id == p.id && t.status == Status::Done)
            {
                true
            } else {
                pending = true;
                continue;
            };
            if accepted == any {
                return if any { 1 } else { -1 };
            }
        }
        if pending {
            0
        } else if any {
            -1
        } else {
            1
        }
    }
    pub fn waiting(&self, tasks: &[Task]) -> bool {
        self.program.vertices.iter().any(|v| {
            v.action.is_some()
                && self
                    .state
                    .nodes
                    .get(&v.id)
                    .is_none_or(|s| s.outcome.is_none())
                && self.signal(v, tasks) != 0
        })
    }
    pub fn advance(&mut self, tick: u32, tasks: &[Task], devices: &[Device]) {
        let completed = tasks.iter().filter(|t| t.status == Status::Done).count();
        for &i in &self.program.order {
            let v = &self.program.vertices[i];
            if self.skipped(&v.id)
                || self
                    .state
                    .nodes
                    .get(&v.id)
                    .is_some_and(|s| s.outcome.is_some())
            {
                continue;
            }
            let input = self.signal(v, tasks);
            if input == 0 {
                continue;
            }
            let Some(action) = &v.action else {
                if input < 0 {
                    self.state.skipped.push(v.id.clone())
                }
                continue;
            };
            let step = self
                .state
                .nodes
                .entry(v.id.clone())
                .or_insert_with(|| Step {
                    since: tick,
                    ..Default::default()
                });
            let elapsed = tick.saturating_sub(step.since);
            step.outcome = if input < 0 {
                Some(Outcome::Skipped)
            } else {
                match action {
                    Action::Join { .. } => Some(Outcome::Out),
                    Action::Delay { steps } => (elapsed >= *steps).then_some(Outcome::Out),
                    Action::Wait {
                        conditions,
                        r#match,
                        ..
                    }
                    | Action::Branch {
                        conditions,
                        r#match,
                    } => {
                        let (checks, readings): (Vec<bool>, Vec<_>) = conditions
                            .iter()
                            .map(|c| c.sample(tick, devices, completed))
                            .unzip();
                        step.readings = Some(readings);
                        let yes = if *r#match == Mode::All {
                            checks.iter().all(|b| *b)
                        } else {
                            checks.iter().any(|b| *b)
                        };
                        step.checks = Some(checks);
                        if yes {
                            Some(Outcome::Yes)
                        } else if matches!(action,Action::Wait{timeout,..} if elapsed<*timeout) {
                            None
                        } else {
                            Some(Outcome::No)
                        }
                    }
                }
            };
            if step.outcome.is_some() {
                step.at = Some(tick)
            }
        }
    }
}
