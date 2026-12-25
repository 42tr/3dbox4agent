//! Compile an editor document or a hall draft to an immutable training course.
use super::geometry::{Block, Bounds, Gate, Geometry, V};
use crate::{
    common::*,
    scene::document::{self, course_id, invalid, training_options},
};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    f64::consts::PI,
    sync::{Arc, LazyLock},
};

const OPTIONS: [&str; 5] = [
    "navigation",
    "flightModel",
    "sensors",
    "difficulty",
    "scoring",
];
const TIMES: [&str; 3] = ["timeLimitSeconds", "countdownSeconds", "takeoffHeight"];
const PRESETS: [(&str, &str); 4] = [
    ("hall-basic-v1", "室内三环入门"),
    ("hall-rings-v1", "室内五环进阶"),
    ("hall-squares-v1", "八方框往返"),
    ("hall-complete-v1", "十三器材全程"),
];
static HALL: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../world/src/drone-training/hall.json"
    ))
    .unwrap()
});
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Drone {
    pub radius: f64,
    pub max_speed: f64,
    pub max_acceleration: f64,
    pub max_yaw_rate: f64,
}
#[derive(Deserialize)]
pub struct Finish {
    pub center: V,
    pub radius: f64,
}
pub struct Course {
    pub route: std::sync::OnceLock<super::navigation::Route>,
    pub raw: Value,
    pub digest: String,
    pub hall: Bounds,
    pub gates: Vec<Gate>,
    pub sequence: Vec<usize>,
    pub finish: Option<Finish>,
    pub drone: Drone,
    pub spawn: V,
    pub yaw: f64,
    pub takeoff: f64,
    pub limit: f64,
    pub countdown: f64,
    pub geometry: Geometry,
    pub planned: bool,
    pub dynamics: bool,
}
pub fn keys(v: &Value, fields: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|m| m.keys().all(|k| fields.contains(&k.as_str())))
}
fn from<T: DeserializeOwned>(v: &Value) -> Api<T> {
    serde_json::from_value(v.clone()).map_err(|_| invalid("invalid_course"))
}
fn range(v: &Value, l: f64, h: f64) -> bool {
    v.as_f64().is_some_and(|x| (l..=h).contains(&x))
}
fn vector(v: &Value, len: usize, l: f64, h: f64) -> bool {
    array(v).len() == len && array(v).iter().all(|v| range(v, l, h))
}
fn name(v: &Value) -> bool {
    !s(v).trim().is_empty() && s(v).encode_utf16().count() <= 80
}
fn drone(d: &Value) -> bool {
    range(&d["radius"], 0.1, 0.6)
        && range(&d["maxSpeed"], 0.5, 10.)
        && range(&d["maxAcceleration"], 1., 20.)
        && range(&d["maxYawRate"], 0.2, 4.)
}
fn timing(v: &Value) -> bool {
    range(&v["takeoffHeight"], 0.5, 10.)
        && range(&v["timeLimitSeconds"], 10., 240.)
        && range(&v["countdownSeconds"], 0., 10.)
}
fn pair(v: &Value) -> [f64; 2] {
    [n(&v[0]), n(&v[1])]
}
fn xyz(v: &Value) -> V {
    V([n(&v[0]), n(&v[1]), n(&v[2])])
}
fn preset_config(id: &str) -> Api<Value> {
    let &(id, name) = PRESETS
        .iter()
        .find(|p| p.0 == id)
        .ok_or_else(|| bad("unknown_preset"))?;
    let mut c = HALL.clone();
    if id == PRESETS[0].0 {
        return Ok(c);
    }
    c["id"] = id.into();
    c["name"] = name.into();
    let shape = match id {
        "hall-rings-v1" => Some("circle"),
        "hall-squares-v1" => Some("square"),
        _ => None,
    };
    c["sequence"] = Value::Array(
        array(&c["gates"])
            .iter()
            .filter(|g| shape.is_none_or(|shape| g["shape"] == shape))
            .map(|g| g["id"].clone())
            .collect(),
    );
    if id != "hall-rings-v1" {
        c["baselinePolicy"] = "waypoints-v2".into()
    }
    Ok(c)
}
pub fn presets() -> Value {
    Value::Array(PRESETS.iter().map(|&(id,name)|{
        let c=preset_config(id).unwrap();
        json!({"id":id,"name":name,"version":c["version"],"gates":array(&c["sequence"]).len(),"totalEquipment":array(&c["gates"]).len(),"timeLimitSeconds":c["timeLimitSeconds"]})
    }).collect())
}
pub fn digest(raw: &Value) -> String {
    hash(if raw.get("layout").is_some() {
        canonical(raw)
    } else {
        encode(raw)
    })
}
impl Course {
    pub fn preset(id: &str) -> Api<Arc<Self>> {
        Self::new(preset_config(id)?)
    }
    pub fn compile(draft: &Value, version: u64) -> Api<Arc<Self>> {
        let c = if draft["format"] == "3dbox-drone-course-draft-v2" {
            scene_draft(draft, version)?
        } else {
            hall_draft(draft, version)?
        };
        Self::new(c)
    }
    pub fn presentation(raw: &Value) -> Api<Arc<Self>> {
        let c = if let Some(draft) = raw.get("editableDraft") {
            Self::compile(draft, u(&raw["version"]))?
        } else {
            Self::preset(s(&raw["id"]))?
        };
        if canonical(&c.raw) != canonical(raw) {
            return Err(invalid("unsupported_training_layout"));
        }
        Ok(c)
    }
    fn new(c: Value) -> Api<Arc<Self>> {
        if !matches!(u(&c["version"]), 1..=9_007_199_254_740_991) {
            return Err(invalid("invalid_course: identity"));
        }
        let blocks: Vec<Block> = from(&c["boxes"])?;
        let hall: Bounds = from(&c["hall"])?;
        let gates: Vec<Gate> = from(&c["gates"])?;
        let drone: Drone = from(&c["drone"])?;
        let finish: Option<Finish> = from(&c["finish"])?;
        let scene = c["layout"] == "scene-project-v1";
        let spawn = xyz(&c["spawn"]);
        let takeoff = n(&c["takeoffHeight"]);
        let r = drone.radius;
        let geometry = Geometry::new(&blocks, hall, &gates, c["gateSupports"] == "procedural-v1");
        if blocks
            .iter()
            .any(|b| b.center.0.iter().any(|n| n.abs() > 10000.))
        {
            return Err(invalid("invalid_course: box"));
        }
        let sequence = array(&c["sequence"])
            .iter()
            .map(|id| {
                gates
                    .iter()
                    .position(|g| g.id == s(id))
                    .ok_or_else(|| invalid("invalid_course: sequence"))
            })
            .collect::<Api<Vec<_>>>()?;
        for (i, g) in gates.iter().enumerate() {
            for other in &gates[..i] {
                if (g.center - other.center).length() < 1. {
                    return Err(if scene {
                        invalid("器材中心之间至少需要间隔 1 m")
                    } else {
                        invalid(&format!(
                            "{} 与 {} 的中心至少需要间隔 1 m",
                            g.name, other.name
                        ))
                    });
                }
            }
        }
        if takeoff <= spawn[1]
            || takeoff >= hall.max[1] - r
            || (0..3).any(|i| spawn[i] <= hall.min[i] || spawn[i] >= hall.max[i])
            || geometry
                .sweep(spawn, V([spawn[0], takeoff, spawn[2]]), r)
                .is_some()
        {
            return Err(invalid(if scene {
                "起点或起飞通道被遮挡，请调整起点或起飞高度"
            } else {
                "起点或起飞通道被结构遮挡，请移动起点或降低起飞高度"
            }));
        }
        if let Some(f) = &finish {
            if geometry.sweep(f.center, f.center, f.radius).is_some() {
                return Err(invalid("终点球与障碍重叠，请调整位置或半径"));
            }
        }
        if c.get("layout").is_some() {
            for &i in &sequence {
                let g = &gates[i];
                let v = g.normal * 1.2;
                if geometry
                    .sweep(g.center - v, g.center + v, r + 0.02)
                    .is_some()
                {
                    let reason = if scene {
                        "开口或前后通道被遮挡，请调整器材或障碍"
                    } else {
                        "开口或前后通道受阻，请调整位置、方向或净空"
                    };
                    return Err(invalid(&format!("{}：{reason}", g.name)));
                }
            }
        }
        Ok(Arc::new(Self {
            route: Default::default(),
            digest: digest(&c),
            hall,
            spawn,
            yaw: n(&c["spawnYaw"]),
            gates,
            sequence,
            drone,
            finish,
            takeoff,
            limit: n(&c["timeLimitSeconds"]),
            countdown: n(&c["countdownSeconds"]),
            geometry,
            planned: c["navigation"] == "astar-3d-v1",
            dynamics: c["flightModel"] == "multirotor-dynamics-v1",
            raw: c,
        }))
    }
}
fn hall_draft(d: &Value, version: u64) -> Api<Value> {
    if d["format"] != "3dbox-drone-course-draft-v1"
        || !keys(
            d,
            &[
                "format",
                "id",
                "name",
                "sourceAssetSha256",
                "drone",
                "spawn",
                "headingDegrees",
                "takeoffHeight",
                "timeLimitSeconds",
                "countdownSeconds",
                "sequence",
                "gates",
                "difficulty",
                "scoring",
                "navigation",
                "flightModel",
                "sensors",
            ],
        )
    {
        return Err(invalid("请选择有效的课程草稿文件"));
    }
    if !course_id(s(&d["id"])) && !PRESETS.iter().any(|p| p.0 == d["id"]) {
        return Err(invalid("课程标识无效，请另存课程副本"));
    }
    if !name(&d["name"]) {
        return Err(invalid("课程名称需要 1–80 个字符"));
    }
    if d["sourceAssetSha256"] != HALL["source"]["assetSha256"] {
        return Err(invalid("场馆模型版本不匹配，请从当前场馆重新创建课程"));
    }
    if !keys(
        &d["drone"],
        &["radius", "maxSpeed", "maxAcceleration", "maxYawRate"],
    ) || !drone(&d["drone"])
    {
        return Err(invalid(
            "机体参数超出范围：半径 0.1–0.6 m、速度 0.5–10 m/s、加速度 1–20 m/s²、转速 0.2–4 rad/s",
        ));
    }
    if !vector(&d["spawn"], 2, 20., 80.) || !range(&d["headingDegrees"], -180., 180.) {
        return Err(invalid("起点或机头方向无效"));
    }
    let r = n(&d["drone"]["radius"]);
    let hall: Bounds = from(&HALL["hall"])?;
    if !timing(d) || n(&d["takeoffHeight"]) <= hall.min[1] + r + 0.05 {
        return Err(invalid(
            "请检查起飞高度（需高于机体半径）、时限（10–240 秒）和倒计时（0–10 秒）",
        ));
    }
    let original = array(&HALL["gates"]);
    let input = array(&d["gates"]);
    let inputs: HashMap<_, _> = input.iter().map(|g| (s(&g["id"]), g)).collect();
    if inputs.len() != original.len() || input.len() != original.len() {
        return Err(invalid("须保留场馆全部 13 个器材的稳定标识"));
    }
    let mut gates = Vec::new();
    for old in original {
        let title = s(&old["name"]);
        let fail = |reason: &str| invalid(&format!("{title}：{reason}"));
        let g = inputs
            .get(s(&old["id"]))
            .ok_or_else(|| fail("位置、方向或净空无效"))?;
        if !keys(g, &["id", "center", "yawDegrees", "clearance"])
            || !vector(&g["center"], 3, 0., 100.)
            || !range(&g["yawDegrees"], -180., 180.)
            || !vector(&g["clearance"], 2, 0.8, 6.)
        {
            return Err(fail("位置、方向或净空无效"));
        }
        let [w, h] = pair(&g["clearance"]);
        if old["shape"] == "circle" && w != h {
            return Err(fail("圆环的宽高必须相同"));
        }
        if w.min(h) <= 2. * (r + 0.1) {
            return Err(fail("开口需要比机体直径至少大 0.2 m"));
        }
        let angle = n(&g["yawDegrees"]) * PI / 180.;
        let (sin, cos) = angle.sin_cos();
        let mut next = old.clone();
        extend(
            &mut next,
            json!({"center":g["center"],"normal":[sin,0,-cos],"inner":[w/2.,h/2.]}),
        );
        let frame: Gate = from(&next)?;
        let ext = frame.extent();
        if (0..3).any(|i| {
            frame.center[i] - ext[i] < hall.min[i] + 0.05
                || frame.center[i] + ext[i] > hall.max[i] - 0.05
        }) || frame.center[1] + ext[1] > 12.7
        {
            return Err(fail("器材边框须位于围网内，顶部低于 12.7 m"));
        }
        gates.push(next)
    }
    let sequence = array(&d["sequence"]);
    let mut seen = HashSet::new();
    if !(1..=13).contains(&sequence.len())
        || sequence
            .iter()
            .any(|id| !seen.insert(s(id)) || !gates.iter().any(|g| g["id"] == *id))
    {
        return Err(invalid("路线需要 1–13 个不重复的场馆器材"));
    }
    training_options(d)?;
    let mut c = HALL.clone();
    c["boxes"].as_array_mut().unwrap().retain(|b| {
        !original.iter().any(|g| {
            s(&b["id"])
                .strip_prefix(s(&g["id"]))
                .is_some_and(|v| v.starts_with('-'))
        })
    });
    extend(
        &mut c,
        json!({"id":d["id"],"name":s(&d["name"]).trim(),"version":version,"gates":gates,"sequence":d["sequence"],
        "drone":d["drone"],"spawn":[d["spawn"][0],hall.min[1]+r+0.02,d["spawn"][1]],"spawnYaw":n(&d["headingDegrees"])*PI/180.,
        "layout":"editable-hall-v1","gateSupports":"procedural-v1","baselinePolicy":"waypoints-v2","editableDraft":d}),
    );
    extend(&mut c, select(d, &TIMES));
    extend(&mut c, select(d, &OPTIONS));
    Ok(c)
}
fn scene_draft(d: &Value, version: u64) -> Api<Value> {
    if !keys(d, &["format", "id", "name", "scene"]) || !course_id(s(&d["id"])) || !name(&d["name"])
    {
        return Err(invalid("场景训练课程格式或名称无效"));
    }
    if encode(d).len() > 512 << 10 {
        return Err(invalid(
            "训练工程配置超过 512 KiB，请精简对象或导入来源映射",
        ));
    }
    let doc = &d["scene"];
    document::validate(doc)?;
    let t = &doc["droneTraining"];
    if !range(&t["ceiling"], 2., 100.) || !timing(t) {
        return Err(invalid("请配置训练边界高度、起飞高度与时限"));
    }
    if !drone(&t["drone"]) {
        return Err(invalid("飞行参数超出支持范围"));
    }
    let draft_gates = array(&t["gates"]);
    let gate_ids: HashSet<_> = draft_gates.iter().map(|g| s(&g["entityId"])).collect();
    let refs: HashSet<_> = gate_ids
        .iter()
        .copied()
        .chain([s(&t["startEntityId"]), s(&t["finishEntityId"])])
        .filter(|id| !id.is_empty())
        .collect();
    if draft_gates.is_empty() || refs.len() != draft_gates.len() + 2 {
        return Err(invalid("请选择不同的起点、终点与 1–64 个路线器材"));
    }
    let entities = array(&doc["entities"]);
    let by_id: HashMap<_, _> = entities.iter().map(|e| (s(&e["id"]), e)).collect();
    let flags = |id: &str| {
        let mut item = by_id.get(id);
        let (mut hidden, mut mobile, mut gate) = (false, false, false);
        while let Some(e) = item {
            hidden |= e["hidden"] == true;
            mobile |= e["kind"] == "agent";
            gate |= gate_ids.contains(s(&e["id"]));
            item = by_id.get(s(&e["parentId"]));
        }
        (hidden, mobile, gate)
    };
    let get = |id: &str| {
        let (hidden, mobile, _) = flags(id);
        by_id
            .get(id)
            .copied()
            .filter(|_| !hidden && !mobile)
            .ok_or_else(|| {
                let label = by_id.get(id).map_or(id, |e| s(&e["name"]));
                invalid(&format!("训练引用须为可见的静态对象：{label}"))
            })
    };
    let center = |e: &Value| xyz(&e["position"]) + V([0., n(&e["size"][1]) / 2., 0.]);
    let start = get(s(&t["startEntityId"]))?;
    let finish_entity = get(s(&t["finishEntityId"]))?;
    let radius = n(&t["drone"]["radius"]);
    let finish = center(finish_entity);
    let fr = n(&t["finishRadius"]);
    if !(0.5..=5.).contains(&fr) || fr <= radius + 0.1 {
        return Err(invalid("终点半径须大于机体半径至少 0.1 m"));
    }
    let size = n(&doc["world"]["worldSize"]);
    let bounds = V([size, n(&t["ceiling"]), size]);
    let mut gates = Vec::new();
    let mut sequence = Vec::new();
    for row in draft_gates {
        let e = get(s(&row["entityId"]))?;
        let [w, h] = pair(&row["clearance"]);
        if !vector(&row["clearance"], 2, 0.8, 6.)
            || row["shape"] != "square" && w != h
            || w.min(h) <= 2. * (radius + 0.1)
        {
            return Err(invalid(&format!(
                "{}：开口须为 0.8–6 m，且比机体直径至少大 0.2 m",
                s(&e["name"])
            )));
        }
        let id = format!("gate-{}", &hash(canonical(&e["id"]))[..24]);
        let (sin, cos) = n(&e["rotation"]).sin_cos();
        let [x, y, z] = xyz(&row["centerOffset"]).0;
        let [ox, oy, oz] = center(e).0;
        let label: String = s(&e["name"])
            .chars()
            .scan(0, |len, c| {
                *len += c.len_utf16();
                (*len <= 80).then_some(c)
            })
            .collect();
        let mut gate = json!({"id":id,"entityId":id,"sourceEntityId":e["id"],"name":label,"shape":row["shape"],
            "center":[ox+x*cos+z*sin,oy+y,oz-x*sin+z*cos],"normal":[-sin,0,-cos],"inner":[w/2.,h/2.],"band":0.12,"thickness":0.12});
        let g: Gate = from(&gate)?;
        let extent = g.extent();
        if let Some(height) = row.get("suspensionHeight") {
            if !range(height, g.center[1] + extent[1] + 0.01, bounds[1] - 0.09) {
                return Err(invalid(&format!(
                    "{label}：吊点须高于边框并在限高下方预留 0.09 m"
                )));
            }
            gate["suspensionHeight"] = height.clone();
        }
        if (0..3).any(|i| g.center[i] - extent[i] <= 0. || g.center[i] + extent[i] >= bounds[i]) {
            return Err(invalid(&format!("{label}：边框须位于训练边界内")));
        }
        gates.push(gate);
        sequence.push(id)
    }
    if (0..3).any(|i| finish[i] - fr <= 0. || finish[i] + fr >= bounds[i]) {
        return Err(invalid("终点球须完全位于训练边界内"));
    }
    if gates
        .iter()
        .any(|g| (xyz(&g["center"]) - finish).length() < fr + radius + 1.)
    {
        return Err(invalid("终点须与器材中心留出足够距离"));
    }
    let mut boxes = Vec::new();
    for e in entities.iter().filter(|e| e["kind"] == "obstacle") {
        let (hidden, mobile, gate) = flags(s(&e["id"]));
        if hidden || gate {
            continue;
        }
        if mobile {
            return Err(invalid(&format!(
                "训练障碍不能属于移动设备：{}",
                s(&e["name"])
            )));
        }
        let (sin, cos) = n(&e["rotation"]).sin_cos();
        boxes.push(json!({"id":format!("scene-box-{}",boxes.len()),"sourceEntityId":e["id"],"center":center(e),"half":xyz(&e["size"])*0.5,
            "axes":[[cos,0,-sin],[0,1,0],[sin,0,cos]],"layer":"structure"}))
    }
    if boxes.len() > 600 {
        return Err(invalid("训练障碍最多 600 个"));
    }
    let (sin, cos) = n(&start["rotation"]).sin_cos();
    let spawn = &start["position"];
    let mut course = json!({"format":"3dbox-drone-course-v1","id":d["id"],"name":s(&d["name"]).trim(),"version":version,
        "source":{"asset":"scene-document-v1","assetSha256":hash(canonical(doc)),"coordinates":"east-up-south","sceneId":doc["id"]},
        "hall":{"min":[0,0,0],"max":bounds},"drone":t["drone"],"spawn":[spawn[0],n(&spawn[1])+radius+0.02,spawn[2]],
        "spawnYaw":-sin.atan2(cos),"boxes":boxes,"gates":gates,"sequence":sequence,
        "finish":{"entityId":finish_entity["id"],"center":finish,"radius":fr},"layout":"scene-project-v1",
        "baselinePolicy":"waypoints-v2","sceneDocument":doc,"editableDraft":d});
    extend(&mut course, select(t, &TIMES));
    extend(&mut course, select(t, &OPTIONS));
    Ok(course)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identifiers_match_published_hall_presets() {
        let hashes = [
            "168de11b60599ef97c25971f20e668b72539a37811522a8c6831bc028929bc66",
            "2a4baa9bfe1f146df43b68827d09aa8588d7d363fa68ed1be1523368344c0524",
            "6f04cc47b88631efee6017c6cad9646db407423d64878d07982ed8cd1084333a",
            "b53771560c6928eadc1e7976dac3f88d0143b8e28f2920dc5ff9c52125671ac0",
        ];
        for ((id, _), expected) in PRESETS.into_iter().zip(hashes) {
            let course = Course::preset(id).unwrap();
            assert_eq!(course.digest, expected);
            assert_eq!(Course::presentation(&course.raw).unwrap().digest, expected);
        }
    }
}
