use super::{
    course::Course,
    flight::{axes, Flight, State, DT},
    geometry::V,
};
use crate::common::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{collections::HashSet, f64::consts::PI};

fn random(seed: u32, tick: u64, index: usize) -> f64 {
    let mut v = seed
        ^ ((tick + 1) as u32).wrapping_mul(0x9e3779b1)
        ^ ((index + 1) as u32).wrapping_mul(0x85ebca6b);
    v ^= v >> 16;
    v = v.wrapping_mul(0x7feb352d);
    v ^= v >> 15;
    v = v.wrapping_mul(0x846ca68b);
    (v ^ (v >> 16)) as f64 / 4294967296.
}
struct Pose {
    origin: V,
    forward: V,
    right: V,
    up: V,
}
fn camera(frame: &State, c: &Value) -> Pose {
    let (f, r) = axes(frame.yaw);
    let up = frame.attitude.unwrap_or_default().up(f, r);
    let forward = (f - up * f.dot(up)).unit();
    let right = forward.cross(up).unit();
    let mount = &c["mount"];
    let origin =
        frame.position + (right * n(&mount[0]) + (up * n(&mount[1]) + forward * (-n(&mount[2]))));
    let y = n(&c["yaw"]) * PI / 180.;
    let p = n(&c["pitch"]) * PI / 180.;
    let f = ((forward * y.cos() + right * y.sin()) * p.cos() + up * p.sin()).unit();
    let r = f.cross(up).unit();
    Pose {
        origin,
        forward: f,
        right: r,
        up: r.cross(f).unit(),
    }
}
fn render(course: &Course, frame: &State, c: &Value, id: &str) -> Value {
    let width = u(&c["resolution"][0]) as usize;
    let height = u(&c["resolution"][1]) as usize;
    let pose = camera(frame, c);
    let fx = width as f64 / (2. * (n(&c["fov"]) * PI / 360.).tan());
    let cx = (width - 1) as f64 / 2.;
    let cy = (height - 1) as f64 / 2.;
    let mut rgb = Vec::with_capacity(width * height * 3);
    let mut depth = Vec::with_capacity(width * height * 4);
    let gate_ids: HashSet<_> = course.gates.iter().map(|g| g.id.as_str()).collect();
    let mut visible: Vec<(&str, usize, [usize; 4])> = vec![];
    let range = n(&c["range"]);
    let seed = u(&c["seed"]) as u32;
    let rgb_noise = n(&c["rgbNoise"]);
    let depth_noise = n(&c["depthNoise"]);
    for y in 0..height {
        for x in 0..width {
            let index = y * width + x;
            let ray = (pose.forward
                + (pose.right * ((x as f64 - cx) / fx) + pose.up * ((cy - y as f64) / fx)))
                .unit();
            let hit = course.geometry.sweep(
                pose.origin,
                pose.origin + ray * (range / ray.dot(pose.forward)),
                0.,
            );
            let t = hit.as_ref().map_or(0., |h| h.t);
            let color = match hit {
                Some(h) if gate_ids.contains(h.id) => {
                    if let Some((_, count, b)) = visible.iter_mut().find(|v| v.0 == h.id) {
                        *count += 1;
                        *b = [b[0].min(x), b[1].min(y), b[2].max(x), b[3].max(y)];
                    } else {
                        visible.push((h.id, 1, [x, y, x, y]))
                    }
                    [125., 186., 73.]
                }
                Some(h) if h.id == "floor" => [146., 150., 145.],
                Some(h) if h.layer == "boundary" => [119., 130., 140.],
                Some(_) => [72., 90., 105.],
                None => [21., 29., 43.],
            };
            for (j, channel) in color.into_iter().enumerate() {
                let noise = (random(seed, frame.tick, index * 3 + j) - 0.5) * 2. * rgb_noise;
                rgb.push((channel * (1. - 0.25 * t) + noise).round().clamp(0., 255.) as u8);
            }
            let z = if t == 0. {
                0.
            } else {
                (t * range + (random(seed, frame.tick, index + 300000) - 0.5) * 2. * depth_noise)
                    .clamp(0.001, range)
            };
            depth.extend_from_slice(&(z as f32).to_le_bytes());
        }
    }
    let gates: Vec<_> = visible
        .into_iter()
        .map(|(id, count, bounds)| json!({"gateId":id,"pixels":count,"bounds":bounds}))
        .collect();
    json!({"format":"3dbox-drone-camera-v1","renderer":"collision-geometry-raycast-v1","source":"场馆边界、碰撞代理与器材几何；不含 GLB 贴图和装饰细节",
        "frameId":id,"capturedTick":frame.tick,"capturedSeconds":frame.tick as f64*DT,"resolution":[width,height],
        "intrinsics":{"fx":fx,"fy":fx,"cx":cx,"cy":cy},"extrinsics":{"coordinates":"east-up-south","opticalAxes":"right-down-forward",
        "position":pose.origin,"right":pose.right,"down":pose.up*(-1.),"forward":pose.forward},"near":0.001,"far":range,
        "rgb":{"encoding":"rgb8-base64","data":STANDARD.encode(&rgb)},
        "depth":{"encoding":"float32-le-base64","units":"metres-optical-z","invalid":0,"data":STANDARD.encode(&depth)},
        "groundTruth":{"visibleGates":gates},"cost":{"rays":width*height,"bytes":rgb.len()+depth.len()}})
}
fn increment(stats: &mut Value, key: &str, amount: u64) {
    stats[key] = u(&stats[key]).saturating_add(amount).into()
}
impl Flight {
    pub fn observe(&mut self) -> Value {
        let mut v = self.truth();
        let Some(c) = self.course.raw.get("sensors") else {
            return v;
        };
        let seed = u(&c["seed"]) as u32;
        let tick = self.state.tick;
        let period = u(&c["updateEveryTicks"]);
        let mut capture = tick
            .checked_sub(u(&c["latencyTicks"]))
            .map(|t| t / period * period);
        while let Some(t) = capture {
            if random(seed, t, 700000) >= n(&c["dropProbability"]) {
                break;
            }
            capture = t.checked_sub(period)
        }
        if !self.stats.is_object() {
            self.stats = json!({"requests":0,"renderedFrames":0,"rays":0,"bytes":0,"cacheHits":0})
        }
        increment(&mut self.stats, "requests", 1);
        v["truth"] = v.clone();
        let Some(frame) =
            capture.and_then(|t| self.frames.iter().rev().find(|frame| frame.tick <= t))
        else {
            extend(
                &mut v,
                json!({"perception":{"available":false,"reason":"采样尚未到达或已丢帧","deliveredTick":tick},"sensor":null,"observationCost":self.stats}),
            );
            return v;
        };
        let id = hash(encode(&(
            c,
            frame.tick,
            frame.position,
            frame.yaw,
            frame.attitude,
        )));
        let sensor = if let Some(frame) = self
            .sensor_cache
            .iter()
            .find(|frame| frame["frameId"] == id)
        {
            increment(&mut self.stats, "cacheHits", 1);
            frame
        } else {
            let frame = render(&self.course, frame, c, &id);
            if self.sensor_cache.len() >= 2 {
                self.sensor_cache.pop_front();
            }
            increment(&mut self.stats, "renderedFrames", 1);
            for key in ["rays", "bytes"] {
                increment(&mut self.stats, key, u(&frame["cost"][key]))
            }
            self.sensor_cache.push_back(frame);
            self.sensor_cache.back().unwrap()
        };
        let mut position = frame.position;
        for i in 0..3 {
            position[i] +=
                (random(seed, frame.tick, i + 900000) - 0.5) * 2. * n(&c["positionNoise"])
        }
        extend(
            &mut v,
            json!({"perception":{"available":true,"position":position,"yaw":frame.yaw,"sourceTick":frame.tick,
            "deliveredTick":tick,"ageTicks":tick-frame.tick,"noise":{"distribution":"seeded-uniform","positionMetres":c["positionNoise"],
            "depthMetres":c["depthNoise"],"rgbLevels":c["rgbNoise"]}},"sensor":sensor,"observationCost":self.stats}),
        );
        v
    }
}
