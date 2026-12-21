//! Deterministic, bounded 3D A*. The expansion budget covers all segments of
//! one course, including the optional leg from the last gate to the finish.
use super::{course::Course, geometry::V};
use serde_json::{json, Value};
use std::{
    cmp::Ordering,
    collections::{BinaryHeap, HashMap, HashSet},
};

const STEP: f64 = 0.75;
const MARGIN: f64 = 0.16;
const BUDGET: usize = 18_000;
type Cell = [i32; 3];
struct Node {
    cell: Cell,
    cost: f64,
    estimate: f64,
    serial: usize,
}
impl PartialEq for Node {
    fn eq(&self, b: &Self) -> bool {
        self.serial == b.serial
    }
}
impl Eq for Node {}
impl PartialOrd for Node {
    fn partial_cmp(&self, b: &Self) -> Option<Ordering> {
        Some(self.cmp(b))
    }
}
impl Ord for Node {
    fn cmp(&self, b: &Self) -> Ordering {
        b.estimate
            .total_cmp(&self.estimate)
            .then_with(|| b.serial.cmp(&self.serial))
    }
}
pub struct Route {
    pub points: Vec<V>,
    pub data: Value,
}
struct Planner<'a> {
    course: &'a Course,
    expanded: usize,
    radius: f64,
}
impl Planner<'_> {
    fn edge(&self, a: V, b: V, stage: usize) -> bool {
        if self.course.geometry.sweep(a, b, self.radius).is_some() {
            return false;
        }
        for &index in &self.course.sequence[stage..] {
            let gate = &self.course.gates[index];
            let x = (a - gate.center).dot(gate.normal);
            let y = (b - gate.center).dot(gate.normal);
            if x * y > 0. || (y - x).abs() < 1e-10 {
                continue;
            }
            if gate.clear(a.lerp(b, -x / (y - x)), self.course.drone.radius) {
                return false;
            }
        }
        true
    }
    fn leg(&mut self, start: V, goal: V, stage: usize) -> Option<Vec<V>> {
        if self.edge(start, goal, stage) {
            return Some(vec![goal]);
        }
        let position = |p: Cell| start + V(p.map(|n| n as f64 * STEP));
        let mut cost = HashMap::from([([0; 3], 0.)]);
        let mut parents = HashMap::new();
        let mut closed = HashSet::new();
        let mut serial = 0;
        let mut heap = BinaryHeap::from([Node {
            cell: [0; 3],
            cost: 0.,
            estimate: (goal - start).length(),
            serial,
        }]);
        while self.expanded < BUDGET {
            let cur = heap.pop()?;
            if !closed.insert(cur.cell) {
                continue;
            }
            self.expanded += 1;
            let pos = position(cur.cell);
            if self.edge(pos, goal, stage) {
                let mut path = vec![goal];
                let mut id = cur.cell;
                while let Some(&prior) = parents.get(&id) {
                    path.push(position(id));
                    id = prior
                }
                path.reverse();
                let (mut at, mut i) = (start, 0);
                let mut smooth = vec![];
                while i < path.len() {
                    let far = (i + 1..path.len())
                        .rev()
                        .find(|&j| self.edge(at, path[j], stage))
                        .unwrap_or(i);
                    at = path[far];
                    smooth.push(at);
                    i = far + 1
                }
                return Some(smooth);
            }
            let hall = self.course.hall;
            for x in -1..=1 {
                for y in -1..=1 {
                    for z in -1..=1 {
                        let offset = [x, y, z];
                        let cell = std::array::from_fn(|i| cur.cell[i] + offset[i]);
                        if closed.contains(&cell) {
                            continue;
                        }
                        let next = position(cell);
                        if (0..3).any(|i| {
                            next[i] <= hall.min[i] + self.radius
                                || next[i] >= hall.max[i] - self.radius
                        }) {
                            continue;
                        }
                        let g = cur.cost + STEP * V(offset.map(|n| n as f64)).length();
                        if cost.get(&cell).is_some_and(|last| *last <= g)
                            || !self.edge(pos, next, stage)
                        {
                            continue;
                        }
                        cost.insert(cell, g);
                        parents.insert(cell, cur.cell);
                        serial += 1;
                        heap.push(Node {
                            cell,
                            cost: g,
                            estimate: g + (next - goal).length(),
                            serial,
                        })
                    }
                }
            }
        }
        None
    }
    fn plan(&mut self) -> Route {
        let c = self.course;
        let mut start = c.spawn;
        start[1] = c.takeoff;
        let mut points = vec![];
        let mut stages = vec![];
        let mut from = start;
        for (stage, &i) in c.sequence.iter().enumerate() {
            let gate = &c.gates[i];
            let axis = gate.normal * 1.5;
            let approach = gate.center - axis;
            let exit = gate.center + axis;
            let Some(mut segment) = self
                .leg(from, approach, stage)
                .filter(|_| c.geometry.sweep(approach, exit, self.radius).is_none())
            else {
                let reason = if self.expanded >= BUDGET {
                    "规划达到搜索预算，不能确认全局可达；请调整布局或手动训练"
                } else {
                    "未找到满足机体净空的路线，请调整器材或障碍"
                };
                return Route {
                    points: vec![],
                    data: json!({"available":false,"reason":reason,"gateId":gate.id,"expanded":self.expanded,"resolution":STEP}),
                };
            };
            segment.push(exit);
            stages.resize(stages.len() + segment.len(), stage);
            points.extend(segment);
            from = exit;
        }
        if let Some(f) = &c.finish {
            let Some(segment) = self.leg(from, f.center, c.sequence.len()) else {
                return Route {
                    points: vec![],
                    data: json!({"available":false,"reason":"未找到通往独立终点的路线","expanded":self.expanded,"resolution":STEP}),
                };
            };
            stages.resize(stages.len() + segment.len(), c.sequence.len());
            points.extend(segment);
        }
        let length = points
            .iter()
            .fold((0., start), |(length, prev), &p| {
                (length + (p - prev).length(), p)
            })
            .0;
        let data = json!({"available":true,"format":"3dbox-drone-route-v1","points":points,"stages":stages,"expanded":self.expanded,"resolution":STEP,"clearanceMargin":MARGIN,"length":length});
        Route { points, data }
    }
}
impl Course {
    pub fn plan(&self) -> &Route {
        self.route.get_or_init(|| {
            Planner {
                course: self,
                expanded: 0,
                radius: self.drone.radius + MARGIN,
            }
            .plan()
        })
    }
}
