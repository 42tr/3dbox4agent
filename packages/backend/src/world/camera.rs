use crate::common::*;
use serde_json::{json, Value};
use std::{collections::HashMap, fmt::Write};

pub fn mobility(a: &Value) -> &str {
    a["mobility"].as_str().unwrap_or(if a["role"] == "drone" {
        "air"
    } else {
        "ground"
    })
}
fn altitude(a: &Value) -> f64 {
    if mobility(a) == "air" {
        a["flightZ"].as_f64().unwrap_or(16.)
    } else {
        1.5
    }
}
pub fn origin(w: &Value, a: &Value) -> Value {
    let mut z = altitude(a);
    if mobility(a) != "air" {
        z += box_physics::ground_sample(&w["heightfield"], n(&a["x"]), n(&a["y"]))[0];
    }
    json!({"x":a["x"],"y":a["y"],"z":z})
}
fn label(a: &Value) -> String {
    a["name"]
        .as_str()
        .unwrap_or(s(&a["id"]))
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
pub fn refresh_due(w: &Value) -> bool {
    array(&w["agents"]).iter().any(|a| {
        a["camera"]["enabled"] == true
            && u(&w["tick"]).is_multiple_of(u(&a["camera"]["updateTicks"]).max(1))
    })
}

pub fn capture(w: &Value, old: &Value) -> Value {
    let mut frames = json!({});
    for a in array(&w["agents"])
        .iter()
        .filter(|a| a["camera"]["enabled"] == true)
    {
        let id = s(&a["id"]);
        if !old[id].is_null()
            && !u(&w["tick"]).is_multiple_of(u(&a["camera"]["updateTicks"]).max(1))
        {
            frames[id] = old[id].clone();
        } else if let Ok(frame) = render(w, a, &HashMap::new()) {
            frames[id] = frame;
        }
    }
    frames
}

pub fn render(w: &Value, a: &Value, q: &HashMap<String, String>) -> Api<Value> {
    let c = &a["camera"];
    if c["enabled"] != true {
        return Err(err(404, "camera_unavailable"));
    }
    let opt = |key: &str, min: f64, max: f64, default: f64| -> Api<f64> {
        match q.get(key) {
            Some(v) => v
                .parse::<f64>()
                .ok()
                .filter(|v| (min..=max).contains(v))
                .ok_or_else(|| bad("invalid_camera_parameters")),
            None => Ok(default),
        }
    };
    let width = opt("width", 160., 640., n(&c["resolution"][0]))?.round();
    let height = opt("height", 90., 360., n(&c["resolution"][1]))?.round();
    let yaw = opt("yaw", -180., 180., n(&c["yaw"]))?;
    let pitch = opt("pitch", -90., 90., n(&c["pitch"]))?;
    let fov = opt("fov", 30., 120., n(&c["fov"]))?;
    let (sin, cos) = yaw.to_radians().sin_cos();
    let focal = 1. / (fov.to_radians() / 2.).tan();
    let (ax, ay) = (n(&a["x"]), n(&a["y"]));
    let (ox, oy, oz) = (
        ax + n(&c["mount"][0]),
        ay + n(&c["mount"][2]),
        altitude(a) + n(&c["mount"][1]),
    );
    let visible = |x: f64, y: f64, extra: f64| {
        (x - ax).hypot(y - ay) <= n(&c["range"]) + extra && (x - ax) * cos + (y - ay) * sin > 0.
    };
    let project = |x: f64, y: f64, z: f64| {
        let dx = x - ox;
        let dy = y - oy;
        let depth = dx * cos + dy * sin;
        if depth <= 0.25 {
            return None;
        }
        let h = (-dx * sin + dy * cos) / depth * focal;
        if h.abs() > 1.25 {
            return None;
        }
        let v = (z - oz) / depth * focal - pitch.to_radians().tan();
        Some(((1. + h) * width / 2., (1. - v) * height / 2.))
    };
    let mut shapes = String::new();
    for (key, road) in [("obstacles", false), ("roadblocks", true)] {
        for b in array(&w[key]) {
            let (x, y, bw, bh) = (n(&b["x"]), n(&b["y"]), n(&b["w"]), n(&b["h"]));
            if !visible(x + bw / 2., y + bh / 2., if road { 0. } else { bw.max(bh) }) {
                continue;
            }
            for (z, fill, opacity, stroke, line) in [
                if road {
                    (n(&b["height"]), "#b56d51", ".9", "#f3b29a", ".75")
                } else {
                    (n(&b["height"]), "#6f7f8b", ".82", "#c8d4dc", ".38")
                },
                (0., "#1f2b35", ".28", "#a9bac5", ".2"),
            ] {
                let points = [(x, y), (x + bw, y), (x + bw, y + bh), (x, y + bh)]
                    .into_iter()
                    .filter_map(|(x, y)| project(x, y, z))
                    .map(|(x, y)| format!("{x:.1},{y:.1}"))
                    .collect::<Vec<_>>()
                    .join(" ");
                if !points.is_empty() {
                    write!(shapes,r#"<polygon points="{points}" fill="{fill}" fill-opacity="{opacity}" stroke="{stroke}" stroke-opacity="{line}"/>"#).unwrap()
                }
                if road {
                    break;
                }
            }
        }
    }
    for other in array(&w["agents"]) {
        let (x, y) = (n(&other["x"]), n(&other["y"]));
        if a["id"] == other["id"] || !visible(x, y, 0.) {
            continue;
        }
        let Some((x, y)) = project(x, y, altitude(other)) else {
            continue;
        };
        let color = if other["disabled"] == true {
            "#d67875"
        } else if other["status"] == "working" {
            "#88d3be"
        } else {
            "#bbc7e5"
        };
        write!(shapes,r##"<circle cx="{x:.1}" cy="{y:.1}" r="4" fill="{color}" stroke="#ffffff" stroke-opacity=".7"/><text x="{:.1}" y="{:.1}" fill="#ecf3f7" font-size="7">{}</text>"##,x+6.,y-5.,label(other)).unwrap()
    }
    let status = if a["disabled"] == true {
        "已退出".to_owned()
    } else {
        format!("T+{}", w["tick"])
    };
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">
<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#243a4b"/><stop offset=".58" stop-color="#557b86"/><stop offset=".59" stop-color="#24332f"/><stop offset="1" stop-color="#10191d"/></linearGradient></defs>
<rect width="{width}" height="{height}" fill="url(#sky)"/><path d="M0 {} H{width}" stroke="#9dc0c4" stroke-opacity=".24"/>
{shapes}
<path d="M{} {} h18 M{} {} v18" stroke="#e5f1ea" stroke-opacity=".68" stroke-width="1"/>
<rect x="5" y="5" width="{}" height="{}" rx="3" fill="none" stroke="#d7e7e8" stroke-opacity=".24"/>
<rect x="7" y="{}" width="{}" height="15" rx="2" fill="#0b1116" fill-opacity=".68"/>
<text x="12" y="{}" fill="#d7e8e7" font-size="8" font-family="sans-serif">仿真相机 · {} · {status}</text>
<text x="{}" y="{}" text-anchor="end" fill="#b9c9d2" font-size="7" font-family="monospace">{yaw:.0}° / {pitch:.0}° · F{fov:.0}</text>
</svg>"##,
        height * 0.59,
        width / 2. - 9.,
        height / 2.,
        width / 2.,
        height / 2. - 9.,
        width - 10.,
        height - 10.,
        height - 22.,
        width - 14.,
        height - 12.,
        label(a),
        width - 12.,
        height - 12.
    );
    Ok(
        json!({"version":1,"agentId":a["id"],"tick":w["tick"],"width":width,"height":height,"mimeType":"image/svg+xml","yaw":yaw,"pitch":pitch,"fov":fov,"svg":svg}),
    )
}
