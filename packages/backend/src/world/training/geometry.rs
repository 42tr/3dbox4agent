//! East, up, south in metres. Continuous swept spheres and depth rays use
//! the same immutable acceleration structure for the lifetime of a course.
use serde::{Deserialize, Serialize};
use std::{
    f64::consts::PI,
    ops::{Add, Index, IndexMut, Mul, Sub},
};

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(transparent)]
pub struct V(pub [f64; 3]);
impl Index<usize> for V {
    type Output = f64;
    fn index(&self, i: usize) -> &f64 {
        &self.0[i]
    }
}
impl IndexMut<usize> for V {
    fn index_mut(&mut self, i: usize) -> &mut f64 {
        &mut self.0[i]
    }
}
impl Add for V {
    type Output = V;
    fn add(self, b: V) -> V {
        V([self[0] + b[0], self[1] + b[1], self[2] + b[2]])
    }
}
impl Sub for V {
    type Output = V;
    fn sub(self, b: V) -> V {
        V([self[0] - b[0], self[1] - b[1], self[2] - b[2]])
    }
}
impl Mul<f64> for V {
    type Output = V;
    fn mul(self, b: f64) -> V {
        V(self.0.map(|x| x * b))
    }
}
pub const ZERO: V = V([0.; 3]);
pub const UP: V = V([0., 1., 0.]);
const AXES: [V; 3] = [V([1., 0., 0.]), UP, V([0., 0., 1.])];
impl V {
    pub fn dot(self, b: Self) -> f64 {
        self[0] * b[0] + self[1] * b[1] + self[2] * b[2]
    }
    pub fn length(self) -> f64 {
        let max = self[0].abs().max(self[1].abs()).max(self[2].abs());
        if max == 0. {
            return 0.;
        }
        let (mut total, mut compensation) = (0., 0.);
        for n in self.0 {
            let x = n / max;
            let square = x * x - compensation;
            let sum = total + square;
            compensation = (sum - total) - square;
            total = sum
        }
        total.sqrt() * max
    }
    pub fn unit(self) -> Self {
        self * (1. / self.length())
    }
    pub fn cross(self, b: Self) -> Self {
        V([
            self[1] * b[2] - self[2] * b[1],
            self[2] * b[0] - self[0] * b[2],
            self[0] * b[1] - self[1] * b[0],
        ])
    }
    pub fn lerp(self, b: Self, t: f64) -> Self {
        self + (b - self) * t
    }
    pub fn basis(self) -> [V; 3] {
        let n = self.unit();
        let u = n.cross(if n[1].abs() < 0.95 { UP } else { AXES[0] }).unit();
        [u, u.cross(n), n]
    }
}
#[derive(Clone, Debug, Deserialize)]
pub struct Gate {
    pub id: String,
    pub name: String,
    pub center: V,
    pub normal: V,
    pub shape: String,
    pub inner: [f64; 2],
    pub band: f64,
    pub thickness: f64,
    #[serde(rename = "suspensionHeight")]
    pub suspension_height: Option<f64>,
}
impl Gate {
    fn sides(&self) -> usize {
        match self.shape.as_str() {
            "diamond" => 4,
            "hexagon" => 6,
            _ => 0,
        }
    }
    fn bars(&self) -> impl Iterator<Item = ([f64; 2], [f64; 2], [f64; 2], V)> + '_ {
        let count = self.sides();
        (0..count).map(move |i| {
            let angle = 2. * PI * i as f64 / count as f64 + if count == 4 { PI / 4. } else { 0. };
            let (s, c) = angle.sin_cos();
            let r = self.inner[0] + self.band / 2.;
            let half = V([
                (self.inner[0] + self.band) * (PI / count as f64).tan(),
                self.band / 2.,
                self.thickness / 2.,
            ]);
            ([-s * r, c * r], [c, s], [-s, c], half)
        })
    }
    pub fn extent(&self) -> V {
        let mut ext = self.inner.map(|r| r + self.band);
        if self.sides() != 0 {
            ext = [0., 0.];
            for (center, tangent, outward, half) in self.bars() {
                for i in 0..2 {
                    ext[i] = ext[i].max(
                        center[i].abs() + tangent[i].abs() * half[0] + outward[i].abs() * half[1],
                    )
                }
            }
        }
        let angle = self.normal[0].atan2(-self.normal[2]);
        let (c, s) = (angle.cos().abs(), angle.sin().abs());
        V([
            c * ext[0] + s * self.thickness / 2.,
            ext[1],
            s * ext[0] + c * self.thickness / 2.,
        ])
    }
    pub fn clear(&self, point: V, radius: f64) -> bool {
        let [u, v, _] = self.normal.basis();
        let p = point - self.center;
        let (x, y) = (p.dot(u), p.dot(v));
        let r = self.inner[0] - radius;
        match self.shape.as_str() {
            "circle" => x.hypot(y) <= r,
            "diamond" | "hexagon" => self.bars().all(|(_, _, [nx, ny], _)| x * nx + y * ny <= r),
            _ => x.abs() <= r && y.abs() <= self.inner[1] - radius,
        }
    }
}
#[derive(Clone, Deserialize)]
pub struct Block {
    pub id: String,
    pub layer: String,
    pub center: V,
    pub half: V,
    pub axes: [V; 3],
}
#[derive(Clone, Copy, Deserialize)]
pub struct Bounds {
    pub min: V,
    pub max: V,
}
impl Bounds {
    fn at(center: V, ext: V) -> Self {
        Self {
            min: center - ext,
            max: center + ext,
        }
    }
    fn segment(a: V, b: V, r: f64) -> Self {
        Self {
            min: V(std::array::from_fn(|i| a[i].min(b[i]) - r)),
            max: V(std::array::from_fn(|i| a[i].max(b[i]) + r)),
        }
    }
    fn overlaps(self, b: Self) -> bool {
        (0..3).all(|i| self.max[i] >= b.min[i] && self.min[i] <= b.max[i])
    }
    fn union(self, b: Self) -> Self {
        Self {
            min: V(std::array::from_fn(|i| self.min[i].min(b.min[i]))),
            max: V(std::array::from_fn(|i| self.max[i].max(b.max[i]))),
        }
    }
}
enum Primitive {
    Box { center: V, axes: [V; 3], half: V },
    Capsule { a: V, b: V, radius: f64 },
}
struct Shape {
    bounds: Bounds,
    id: String,
    layer: String,
    primitive: Primitive,
}
impl Shape {
    fn block(id: &str, layer: &str, center: V, half: V, axes: [V; 3]) -> Self {
        let extent = V(std::array::from_fn(|i| {
            (0..3).map(|j| axes[j][i].abs() * half[j]).sum()
        }));
        Self {
            id: id.into(),
            layer: layer.into(),
            bounds: Bounds::at(center, extent),
            primitive: Primitive::Box { center, axes, half },
        }
    }
    fn hit(&self, a: V, b: V, radius: f64) -> Option<f64> {
        match self.primitive {
            Primitive::Box { center, axes, half } => {
                let p = a - center;
                let d = b - a;
                let (mut lo, mut hi) = (0.0_f64, 1.0_f64);
                for i in 0..3 {
                    let x = p.dot(axes[i]);
                    let v = d.dot(axes[i]);
                    let h = half[i] + radius;
                    if v.abs() < 1e-12 {
                        if x.abs() > h {
                            return None;
                        }
                        continue;
                    }
                    let l = (-h - x) / v;
                    let u = (h - x) / v;
                    lo = lo.max(l.min(u));
                    hi = hi.min(l.max(u));
                    if lo > hi {
                        return None;
                    }
                }
                Some(lo)
            }
            Primitive::Capsule {
                a: c,
                b: d,
                radius: r,
            } => capsule(a, b, c, d, radius + r),
        }
    }
}
// Split at the capsule endpoint planes. The distance equation in each
// interval is a quadratic, including for an edge of zero length (a sphere).
pub fn capsule(a: V, b: V, c: V, d: V, r: f64) -> Option<f64> {
    let edge = d - c;
    let ee = edge.dot(edge);
    let p = a - c;
    let delta = b - a;
    let (q0, qd) = if ee != 0. {
        (p.dot(edge) / ee, delta.dot(edge) / ee)
    } else {
        (0., 0.)
    };
    let mut cuts = [0., 1., 1., 1.];
    let mut count = 2;
    if qd.abs() > 1e-12 {
        for plane in [0., 1.] {
            let t = (plane - q0) / qd;
            if t > 0. && t < 1. {
                cuts[count] = t;
                count += 1
            }
        }
        cuts[..count].sort_unstable_by(f64::total_cmp);
    }
    for pair in cuts[..count].windows(2) {
        let (lo, hi) = (pair[0], pair[1]);
        let q = q0 + qd * (lo + hi) / 2.;
        let (off, vel) = if q <= 0. {
            (p, delta)
        } else if q >= 1. {
            (p - edge, delta)
        } else {
            (p - edge * q0, delta - edge * qd)
        };
        let (aa, bb, cc) = (vel.dot(vel), 2. * off.dot(vel), off.dot(off) - r * r);
        if aa * lo * lo + bb * lo + cc <= 1e-10 {
            return Some(lo);
        }
        if aa < 1e-16 {
            continue;
        }
        let disc = bb * bb - 4. * aa * cc;
        if disc < 0. {
            continue;
        }
        let t = (-bb - disc.sqrt()) / (2. * aa);
        if t >= lo - 1e-10 && t <= hi + 1e-10 {
            return Some(t.max(lo));
        }
    }
    None
}

pub struct Hit<'a> {
    pub t: f64,
    pub id: &'a str,
    pub layer: &'a str,
}
struct Node {
    bounds: Bounds,
    children: Children,
}
enum Children {
    Leaf(Vec<usize>),
    Branch(Box<[Node; 2]>),
}
impl Node {
    fn new(shapes: &[Shape], indices: &mut [usize]) -> Self {
        let bounds = indices
            .iter()
            .map(|&i| shapes[i].bounds)
            .reduce(Bounds::union)
            .unwrap();
        let children = if indices.len() <= 6 {
            Children::Leaf(indices.to_vec())
        } else {
            let ext = bounds.max - bounds.min;
            let axis = (0..3).max_by(|&a, &b| ext[a].total_cmp(&ext[b])).unwrap();
            let center = |i: usize| {
                let b = shapes[i].bounds;
                b.min[axis] + b.max[axis]
            };
            let mid = indices.len() / 2;
            indices.select_nth_unstable_by(mid, |&a, &b| center(a).total_cmp(&center(b)));
            let (l, r) = indices.split_at_mut(mid);
            Children::Branch(Box::new([Self::new(shapes, l), Self::new(shapes, r)]))
        };
        Self { bounds, children }
    }
    fn visit(
        &self,
        shapes: &[Shape],
        area: Bounds,
        a: V,
        b: V,
        r: f64,
        nearest: &mut (f64, usize),
    ) {
        if !area.overlaps(self.bounds) {
            return;
        }
        match &self.children {
            Children::Branch(pair) => {
                for node in pair.iter() {
                    node.visit(shapes, area, a, b, r, nearest)
                }
            }
            Children::Leaf(indices) => {
                for &i in indices {
                    let shape = &shapes[i];
                    if area.overlaps(shape.bounds) {
                        if let Some(t) = shape.hit(a, b, r) {
                            // Preserve the original order when surfaces coincide.
                            if (t, i) < *nearest {
                                *nearest = (t, i)
                            }
                        }
                    }
                }
            }
        }
    }
}
pub struct Geometry {
    shapes: Vec<Shape>,
    root: Node,
}
impl Geometry {
    pub fn new(blocks: &[Block], hall: Bounds, gates: &[Gate], supports: bool) -> Self {
        let mut shapes: Vec<_> = blocks
            .iter()
            .map(|b| Shape::block(&b.id, &b.layer, b.center, b.half, b.axes))
            .collect();
        let wall = [
            ["net-left", "net-right"],
            ["floor", "roof-limit"],
            ["net-back", "front-limit"],
        ];
        for (axis, faces) in wall.iter().enumerate() {
            for (side, name) in faces.iter().enumerate() {
                let mut center = hall.min.lerp(hall.max, 0.5);
                let mut half = (hall.max - hall.min) * 0.5 + V([2.; 3]);
                center[axis] = if side == 0 {
                    hall.min[axis] - 0.5
                } else {
                    hall.max[axis] + 0.5
                };
                half[axis] = 0.5;
                shapes.push(Shape::block(name, "boundary", center, half, AXES));
            }
        }
        for gate in gates {
            let axes = gate.normal.basis();
            let [u, v, w] = axes;
            let [x, y, z] = gate.center.0;
            let circle = gate.shape == "circle";
            if supports || gate.suspension_height.is_some() {
                // Preserve the original procedural hall's arithmetic exactly
                // when replaying a course without a per-frame ceiling mount.
                let (mount, top, bracket) = match gate.suspension_height {
                    Some(height) => (height, y + gate.extent()[1], height + 0.04),
                    None => (14.7, y + gate.inner[1] + gate.band, 14.74),
                };
                let width = if circle { 0.055 } else { 0.05 };
                shapes.push(Shape::block(
                    &format!("{}-suspension", gate.id),
                    "gate-support",
                    V([x, (top + mount) / 2., z]),
                    V([width / 2., (mount - top) / 2., width / 2.]),
                    axes,
                ));
                let half = if circle {
                    V([0.5, 0.045, 0.07])
                } else {
                    V([0.425, 0.0425, 0.07])
                };
                shapes.push(Shape::block(
                    &format!("{}-bracket", gate.id),
                    "gate-support",
                    V([x, bracket, z]),
                    half,
                    axes,
                ));
            }
            if circle {
                let r = gate.inner[0] + gate.band / 2.;
                let radius = gate.band.max(gate.thickness) / 2.;
                let point = |i: usize| {
                    let t = i as f64 * PI / 32.;
                    gate.center + (u * (r * t.cos()) + v * (r * t.sin()))
                };
                for i in 0..64 {
                    let (a, b) = (point(i), point(i + 1));
                    shapes.push(Shape {
                        id: gate.id.clone(),
                        layer: "gate".into(),
                        bounds: Bounds::segment(a, b, radius),
                        primitive: Primitive::Capsule { a, b, radius },
                    })
                }
            } else if gate.sides() != 0 {
                let world = |[x, y]: [f64; 2]| u * x + v * y;
                for (center, tangent, outward, half) in gate.bars() {
                    shapes.push(Shape::block(
                        &gate.id,
                        "gate",
                        gate.center + world(center),
                        half,
                        [world(tangent), world(outward), w],
                    ))
                }
            } else {
                for axis in 0..2 {
                    for sign in [-1., 1.] {
                        let mut half = V([
                            gate.inner[0] + gate.band,
                            gate.inner[1] + gate.band,
                            gate.thickness / 2.,
                        ]);
                        half[axis] = gate.band / 2.;
                        shapes.push(Shape::block(
                            &gate.id,
                            "gate",
                            gate.center + axes[axis] * (sign * (gate.inner[axis] + gate.band / 2.)),
                            half,
                            axes,
                        ))
                    }
                }
            }
        }
        let root = Node::new(&shapes, &mut (0..shapes.len()).collect::<Vec<_>>());
        Self { shapes, root }
    }
    pub fn sweep(&self, a: V, b: V, radius: f64) -> Option<Hit<'_>> {
        let mut nearest = (f64::INFINITY, usize::MAX);
        self.root.visit(
            &self.shapes,
            Bounds::segment(a, b, radius),
            a,
            b,
            radius,
            &mut nearest,
        );
        self.shapes.get(nearest.1).map(|shape| Hit {
            t: nearest.0,
            id: &shape.id,
            layer: &shape.layer,
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scene_mount_only_blocks_the_space_between_its_frame_and_bracket() {
        let bounds = Bounds {
            min: V([0.; 3]),
            max: V([100., 15., 100.]),
        };
        let mut gate: Gate = serde_json::from_value(serde_json::json!({
            "id":"ring","name":"吊环","shape":"circle","inner":[1.27,1.27],
            "center":[55.,7.,59.5],"normal":[0.,0.,-1.],"band":0.12,"thickness":0.12,
            "suspensionHeight":12.
        }))
        .unwrap();
        let probe = |gate: &Gate, height| {
            let geometry = Geometry::new(&[], bounds, std::slice::from_ref(gate), false);
            geometry
                .sweep(V([54., height, 59.5]), V([56., height, 59.5]), 0.05)
                .map(|hit| hit.id.to_owned())
        };
        assert_eq!(probe(&gate, 7.), None);
        assert_eq!(probe(&gate, 11.).as_deref(), Some("ring-suspension"));
        assert_eq!(probe(&gate, 12.04).as_deref(), Some("ring-bracket"));
        assert_eq!(probe(&gate, 12.5), None);
        gate.suspension_height = None;
        assert_eq!(probe(&gate, 11.), None);
    }

    #[test]
    fn hierarchy_preserves_first_collision_and_equal_time_order() {
        use serde_json::Value;
        let course: Value = serde_json::from_str(include_str!(
            "../../../../world/src/drone-training/hall.json"
        ))
        .unwrap();
        let blocks: Vec<Block> = serde_json::from_value(course["boxes"].clone()).unwrap();
        let gates: Vec<Gate> = serde_json::from_value(course["gates"].clone()).unwrap();
        let geo = Geometry::new(
            &blocks,
            serde_json::from_value(course["hall"].clone()).unwrap(),
            &gates,
            false,
        );
        let mut seed = 1u32;
        let mut next = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            seed as f64 / u32::MAX as f64
        };
        let mut point = || V([30. + next() * 40., next() * 16., 20. + next() * 60.]);
        for i in 0..1000 {
            let (a, b) = (point(), point());
            let r = if i % 2 == 0 { 0. } else { 0.2 };
            let expected = geo
                .shapes
                .iter()
                .filter_map(|s| s.hit(a, b, r).map(|t| (t, s.id.as_str())))
                .min_by(|a, b| a.0.total_cmp(&b.0));
            assert_eq!(expected, geo.sweep(a, b, r).map(|h| (h.t, h.id)));
        }
    }
}
