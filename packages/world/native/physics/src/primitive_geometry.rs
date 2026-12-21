//! Geometry for manually controlled devices. A relative command sweeps the
//! physical footprint along one segment and cannot silently detour.
use super::*;
use crate::{
    heightfield::Rect,
    navigation::{self, Obstacle as Area},
    world_execution::Execution,
    world_motion::Motion,
    world_perceptions::{sensor_distance, Block},
};
use serde::{Deserialize, Serialize};

const R: f64 = 0.8;
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Pose {
    pub x: f64,
    pub y: f64,
    pub z: f64,
}
impl Pose {
    pub fn xy(self) -> [f64; 2] {
        [self.x, self.y]
    }
    pub fn distance(self, to: Pose) -> f64 {
        let dx = to.x - self.x;
        let dy = to.y - self.y;
        let dz = to.z - self.z;
        let scale = dx.abs().max(dy.abs()).max(dz.abs());
        if scale == 0.0 {
            return 0.0;
        }
        let terms = [dx / scale, dy / scale, dz / scale];
        let (mut sum, mut c) = (0.0, 0.0);
        for x in terms {
            let y = x * x - c;
            let t = sum + y;
            c = (t - sum) - y;
            sum = t;
        }
        sum.sqrt() * scale
    }
    pub fn along(self, to: Pose, t: f64) -> Self {
        Self {
            x: self.x + (to.x - self.x) * t,
            y: self.y + (to.y - self.y) * t,
            z: self.z + (to.z - self.z) * t,
        }
    }
    pub fn body_fraction(self, to: Pose, center: Pose) -> f64 {
        let (dx, dy, dz) = (to.x - self.x, to.y - self.y, to.z - self.z);
        let (x, y, z) = (self.x - center.x, self.y - center.y, self.z - center.z);
        let dot = x * dx + y * dy + z * dz;
        if dot >= 0.0 {
            return 1.0;
        }
        let gap = x * x + y * y + z * z - 4.0 * R * R;
        if gap <= 1e-9 {
            return 0.0;
        }
        let discriminant = dot * dot - (dx * dx + dy * dy + dz * dz) * gap;
        if discriminant < 0.0 {
            return 1.0;
        }
        let entry = gap / (-dot + discriminant.sqrt());
        if entry <= 1.0 {
            (entry - 1e-7).max(0.0)
        } else {
            1.0
        }
    }
}
impl Execution {
    pub(crate) fn mobility_kind(&self) -> &str {
        self.mobility.as_deref().unwrap_or(if self.role == "drone" {
            "air"
        } else {
            "ground"
        })
    }
    pub(crate) fn pose(&self, m: &Motion, env: &WorldEnvironment) -> Pose {
        let z = if self.mobility_kind() == "air" {
            self.flight_z.unwrap_or(16.0)
        } else {
            1.5 + env.elevation(m.x, m.y)
        };
        Pose { x: m.x, y: m.y, z }
    }
}
struct Prism {
    rect: Rect,
    lower: f64,
    upper: f64,
}
impl Prism {
    fn hits(&self, a: Pose, b: Pose) -> bool {
        let r = &self.rect;
        let (mut low, mut high) = (0.0_f64, 1.0_f64);
        for (start, end, min, max) in [
            (a.x, b.x, r.x - R, r.x + r.w + R),
            (a.y, b.y, r.y - R, r.y + r.h + R),
            (a.z, b.z, self.lower - R, self.upper + R),
        ] {
            let d = end - start;
            if d.abs() < 1e-10 {
                if start < min || start > max {
                    return false;
                }
                continue;
            }
            let (t1, t2) = ((min - start) / d, (max - start) / d);
            low = low.max(t1.min(t2));
            high = high.min(t1.max(t2));
            if low > high {
                return false;
            }
        }
        true
    }
}
impl WorldEnvironment {
    pub(crate) fn sensor_radius(&self, e: &Execution) -> f64 {
        e.sensor_range.unwrap_or(self.state.sensor_range)
    }
    pub(crate) fn survey_surface(&self, x: f64, y: f64) -> (f64, f64) {
        let s = self
            .state
            .heightfield
            .as_ref()
            .map_or([0.0; 4], |h| h.surface(x, y));
        (s[0], s[3])
    }
    pub(crate) fn survey_visible(&self, a: Pose, b: Pose) -> bool {
        let blocks = self
            .state
            .obstacles
            .iter()
            .map(|o| Block {
                x: o.x,
                y: o.y,
                w: o.w,
                h: o.h,
                height: o.height,
            })
            .chain(self.blocks().map(|o| Block {
                x: o.x,
                y: o.y,
                w: o.w,
                h: o.h,
                height: o.height,
            }));
        crate::world_perceptions::visible_heightfield(
            [a.x, a.y, a.z],
            [b.x, b.y, b.z],
            blocks,
            self.state.heightfield.as_ref(),
        )
    }
    fn physical(&self) -> impl Iterator<Item = (Rect, f64)> + '_ {
        self.state
            .obstacles
            .iter()
            .map(|o| {
                (
                    Rect {
                        x: o.x,
                        y: o.y,
                        w: o.w,
                        h: o.h,
                    },
                    o.height,
                )
            })
            .chain(self.blocks().map(|o| {
                (
                    Rect {
                        x: o.x,
                        y: o.y,
                        w: o.w,
                        h: o.h,
                    },
                    o.height,
                )
            }))
    }
    pub(crate) fn travel_obstacles(&self, kind: &str) -> Result<Vec<Area>> {
        self.check()?;
        let mut list: Vec<_> = self
            .physical()
            .map(|(r, _)| Area {
                x: r.x,
                y: r.y,
                w: r.w,
                h: r.h,
                padding: None,
            })
            .collect();
        if let Some(h) = &self.state.heightfield {
            list.extend(h.blocked_cells().iter().map(|r| Area {
                x: r.x,
                y: r.y,
                w: r.w,
                h: r.h,
                padding: None,
            }))
        }
        if let Some(s) = &self.state.surface_domain {
            list.extend(s.masks(kind)?.iter().map(|r| Area {
                x: r.x,
                y: r.y,
                w: r.w,
                h: r.h,
                padding: None,
            }))
        }
        if matches!(self.state.risk_navigation, Some(RiskNavigation::Avoid)) {
            list.extend(self.state.risk_zones.iter().map(|r| Area {
                x: r.x,
                y: r.y,
                w: r.w,
                h: r.h,
                padding: None,
            }))
        }
        Ok(list)
    }
    pub(crate) fn survey_passable(
        &self,
        obstacles: &[Area],
        a: [f64; 2],
        b: [f64; 2],
    ) -> Result<bool> {
        if !navigation::clear_radius(a, b, obstacles, self.world_size(), R) {
            return Ok(false);
        }
        self.state
            .surface_domain
            .as_ref()
            .map_or(Ok(true), |domain| domain.clear("ground", a, b, R))
    }
    pub(crate) fn straight(&self, from: Pose, kind: &str, to: [f64; 2]) -> Result<[f64; 2]> {
        let a = from.xy();
        let flight = if kind == "air" {
            Some(self.flight_map())
        } else {
            None
        };
        let areas = if flight.is_some() {
            vec![]
        } else {
            self.travel_obstacles(kind)?
        };
        let clear = |b: [f64; 2]| match &flight {
            Some(map) => map.clear(
                from,
                Pose {
                    x: b[0],
                    y: b[1],
                    z: from.z,
                },
            ),
            None => navigation::clear_radius(a, b, &areas, self.world_size(), R),
        };
        if clear(to) {
            return Ok(to);
        }
        if !clear(a) {
            return Ok(a);
        }
        let (dx, dy) = (to[0] - a[0], to[1] - a[1]);
        let point = |t: f64| [a[0] + dx * t, a[1] + dy * t];
        let (mut low, mut high) = (0.0, 1.0);
        for _ in 0..36 {
            let mid = (low + high) * 0.5;
            if clear(point(mid)) {
                low = mid
            } else {
                high = mid
            }
        }
        Ok(point((low - 0.001 / sensor_distance(dx, dy)).max(0.0)))
    }
    pub(crate) fn flight_map(&self) -> FlightMap<'_> {
        let blocks = self
            .physical()
            .map(|(rect, height)| {
                let bounds = self
                    .state
                    .heightfield
                    .as_ref()
                    .map_or([0.0; 2], |h| h.bounds(rect));
                Prism {
                    rect,
                    lower: bounds[0],
                    upper: bounds[1] + height,
                }
            })
            .collect();
        FlightMap {
            world: self,
            blocks,
        }
    }
}
pub(crate) struct FlightMap<'a> {
    world: &'a WorldEnvironment,
    blocks: Vec<Prism>,
}
impl FlightMap<'_> {
    pub fn valid(&self, p: Pose) -> bool {
        (2.0 - 1e-8..=35.0 + 1e-8).contains(&(p.z - self.world.elevation(p.x, p.y)))
    }
    pub fn clear(&self, a: Pose, b: Pose) -> bool {
        let size = self.world.world_size();
        if [a.x, a.y, b.x, b.y].iter().any(|v| *v < R || *v > size - R) {
            return false;
        }
        if let Some(h) = &self.world.state.heightfield {
            if !h
                .cuts(a.xy(), b.xy())
                .into_iter()
                .all(|t| self.valid(a.along(b, t)))
            {
                return false;
            }
        } else if !self.valid(a) || !self.valid(b) {
            return false;
        }
        !self.blocks.iter().any(|o| o.hits(a, b))
    }
}

impl FlightMap<'_> {
    pub fn landing_point(&self, x: f64, y: f64) -> Option<Pose> {
        if [x, y]
            .iter()
            .any(|v| *v < R || *v > self.world.world_size() - R)
        {
            return None;
        }
        if let Some(s) = &self.world.state.surface_domain {
            if !s.clear("ground", [x, y], [x, y], R).ok()? {
                return None;
            }
        }
        let mut z = R;
        if let Some(h) = &self.world.state.heightfield {
            let (w, d) = (100.0 / (h.cols - 1) as f64, 100.0 / (h.rows - 1) as f64);
            for row in 0..h.rows - 1 {
                let top = row as f64 * d;
                if top >= y + R || top + d <= y - R {
                    continue;
                }
                for col in 0..h.cols - 1 {
                    let left = col as f64 * w;
                    if left < x + R
                        && left + w > x - R
                        && h.factor(left + w * 0.5, top + d * 0.5).degrees > 12.0
                    {
                        return None;
                    }
                }
            }
            z += h.bounds(Rect {
                x: x - R,
                y: y - R,
                w: R * 2.0,
                h: R * 2.0,
            })[1];
        }
        Some(Pose { x, y, z })
    }
    pub fn landing_column(&self, a: Pose, b: Pose) -> bool {
        if a.xy() != b.xy() {
            return false;
        }
        let Some(ground) = self.landing_point(a.x, a.y) else {
            return false;
        };
        let low = self.world.elevation(a.x, a.y) + 2.0;
        let valid = |p: Pose| self.valid(p) || p.z >= ground.z - 1e-8 && p.z < low;
        valid(a) && valid(b) && !self.blocks.iter().any(|block| block.hits(a, b))
    }
    pub fn near_station(&self, from: Pose) -> Result<bool> {
        let p = self.world.activation_station()?;
        if sensor_distance(from.x - p[0], from.y - p[1]) > 2.8 {
            return Ok(false);
        }
        let areas: Vec<_> = self
            .blocks
            .iter()
            .map(|b| Area {
                x: b.rect.x,
                y: b.rect.y,
                w: b.rect.w,
                h: b.rect.h,
                padding: None,
            })
            .collect();
        Ok(navigation::clear_radius(
            from.xy(),
            p,
            &areas,
            self.world.world_size(),
            0.0,
        ))
    }
    pub fn horizontal(&self, from: Pose, to: Pose) -> Option<Vec<Pose>> {
        if self.clear(from, to) {
            return Some(vec![to]);
        }
        let areas = self
            .blocks
            .iter()
            .filter(|b| from.z >= b.lower - R && from.z <= b.upper + R)
            .map(|b| Area {
                x: b.rect.x,
                y: b.rect.y,
                w: b.rect.w,
                h: b.rect.h,
                padding: Some(R),
            })
            .collect();
        let route =
            navigation::horizontal_route(from.xy(), to.xy(), self.world.world_size(), areas)?;
        let mut path = Vec::with_capacity(route.len());
        let mut last = from;
        for [x, y] in route {
            let p = Pose { x, y, z: from.z };
            if !self.clear(last, p) {
                return None;
            }
            path.push(p);
            last = p;
        }
        Some(path)
    }
    pub fn plan(&self, from: Pose, to: Pose) -> Option<Vec<Pose>> {
        if self.clear(from, to) {
            return Some(vec![to]);
        }
        if from.xy() == to.xy() || !self.clear(from, from) || !self.clear(to, to) {
            return None;
        }
        let terrain = self
            .world
            .state
            .heightfield
            .as_ref()
            .map_or(0.0, |h| h.heights.iter().copied().fold(0.0, f64::max));
        let mut candidates = vec![from.z, to.z, terrain + 2.0];
        candidates.extend(self.blocks.iter().map(|b| b.upper + R + 0.01));
        let cost = |z: f64| (z - from.z).abs() + (z - to.z).abs();
        candidates.sort_by(|&a, &b| cost(a).total_cmp(&cost(b)).then(a.total_cmp(&b)));
        candidates.dedup();
        for z in candidates {
            let (departure, arrival) = (Pose { z, ..from }, Pose { z, ..to });
            if !self.clear(from, departure) || !self.clear(arrival, to) {
                continue;
            }
            if let Some(mut path) = self.horizontal(departure, arrival) {
                if from.z != z {
                    path.insert(0, departure)
                }
                if to.z != z {
                    path.push(to)
                }
                return Some(path);
            }
        }
        None
    }
}
