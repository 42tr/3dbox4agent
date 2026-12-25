//! Validation shared by versioned scene drafts and object templates.
use crate::common::*;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
pub const V1: &str = "3dbox-scene-document-v1";
pub const V2: &str = "3dbox-scene-document-v2";
pub const COMPILER: &str = "scene-compiler-v2";
pub fn invalid(code: &str) -> ApiError {
    err(422, code)
}
pub fn token(v: &str) -> bool {
    token_id(v, 64) && !matches!(v, "__proto__" | "prototype" | "constructor")
}
fn name(v: &Value, max: usize) -> bool {
    v.as_str().is_some_and(|s| s.encode_utf16().count() <= max)
}
fn numeric(v: &Value, len: usize) -> bool {
    array(v).len() == len && array(v).iter().all(Value::is_number)
}
fn affine(m: &Value) -> bool {
    numeric(m, 16)
        && [3, 7, 11].iter().all(|&i| n(&m[i]).abs() < 1e-9)
        && (n(&m[15]) - 1.0).abs() < 1e-9
}
pub fn safe(v: &Value, depth: usize) -> Api<()> {
    if depth > 40 {
        return Err(invalid("工程嵌套过深"));
    }
    match v {
        Value::Object(map) => {
            for (k, v) in map {
                if matches!(k.as_str(), "__proto__" | "prototype" | "constructor") {
                    return Err(invalid("工程含无效字段"));
                }
                safe(v, depth + 1)?
            }
        }
        Value::Array(list) => {
            for v in list {
                safe(v, depth + 1)?
            }
        }
        _ => (),
    }
    Ok(())
}
// Drafts may contain unfinished wiring. Enforce the same shape and size
// limits as the editor, leaving reachability and runtime IDs to compilation.
fn validate_flow_draft(d: &Value) -> Api<()> {
    if let Some(layout) = d.get("taskLayout") {
        let positions = layout
            .as_object()
            .ok_or_else(|| invalid("任务编排画布坐标无效"))?;
        for (id, p) in positions {
            if !token(id)
                || ["x", "y"]
                    .iter()
                    .any(|k| p[*k].as_f64().is_none_or(|n| n.abs() > 100000.0))
            {
                return Err(invalid("任务编排画布坐标无效"));
            }
        }
    }
    let Some(flow) = d["world"].get("taskFlow") else {
        return Ok(());
    };
    let nodes = array(&flow["nodes"]);
    let links = array(&flow["links"]);
    if flow["version"] != 1
        || !flow["nodes"].is_array()
        || nodes.len() > 100
        || !flow["links"].is_array()
        || links.len() > 500
    {
        return Err(invalid("任务编排格式无效"));
    }
    let mut used: HashSet<_> = array(&d["tasks"]).iter().map(|t| s(&t["id"])).collect();
    for node in nodes {
        let id = s(&node["id"]);
        let kind = s(&node["type"]);
        if !token(id)
            || !used.insert(id)
            || !node["name"].is_string()
            || !matches!(kind, "delay" | "wait" | "branch" | "join")
        {
            return Err(invalid("任务编排节点无效或 ID 重复"));
        }
        if matches!(kind, "branch" | "wait") {
            let conditions = array(&node["conditions"]);
            if !(1..=16).contains(&conditions.len())
                || conditions.iter().any(|c| {
                    !matches!(
                        s(&c["kind"]),
                        "tick"
                            | "completed"
                            | "available"
                            | "disabled"
                            | "device"
                            | "battery"
                            | "near"
                    )
                })
            {
                return Err(invalid("任务编排条件格式无效"));
            }
        }
    }
    if links.iter().any(|l| {
        !token(s(&l["from"]))
            || !token(s(&l["to"]))
            || !matches!(s(&l["port"]), "out" | "yes" | "no")
    }) {
        return Err(invalid("任务编排连线格式无效"));
    }
    Ok(())
}

pub fn validate(d: &Value) -> Api<()> {
    if encode(d).len() > 2 << 20 {
        return Err(invalid("工程文本超过 2 MiB"));
    }
    safe(d, 0)?;
    if !matches!(s(&d["format"]), V1 | V2)
        || !token(s(&d["id"]))
        || !name(&d["name"], 100)
        || s(&d["name"]).trim().is_empty()
    {
        return Err(invalid("工程格式、名称或 ID 无效"));
    }
    if !(100..=256).contains(&u(&d["world"]["worldSize"])) {
        return Err(invalid("世界边长应为 100–256 米的整数"));
    }
    let entities = array(&d["entities"]);
    let tasks = array(&d["tasks"]);
    let assets = d["assets"]
        .as_object()
        .filter(|_| {
            d["entities"].is_array()
                && entities.len() <= 1000
                && d["tasks"].is_array()
                && tasks.len() <= 100
        })
        .ok_or_else(|| invalid("工程对象列表无效"))?;
    for (key, a) in assets {
        if !hex_id(key) || a["digest"] != *key || !name(&a["name"], 200) {
            return Err(invalid("资产引用无效"));
        }
    }
    if tasks.iter().any(|t| !token(s(&t["id"]))) {
        return Err(invalid("任务对象或 ID 无效"));
    }
    validate_flow_draft(d)?;
    if d["format"] == V1
        && (d.get("importSources").is_some()
            || entities.iter().any(|e| {
                e.get("visual").is_some() || e.get("parentId").is_some() || e["kind"] == "group"
            }))
    {
        return Err(invalid("节点模型与层级需要 3dbox-scene-document-v2 格式"));
    }
    if let Some(sources) = d.get("importSources") {
        let sources = sources
            .as_object()
            .filter(|m| m.len() <= 100)
            .ok_or_else(|| invalid("导入来源列表无效"))?;
        for (id, source) in sources {
            if !token(id)
                || source["format"] != "3dbox-glb-source-v1"
                || source["id"] != *id
                || !name(&source["label"], 200)
                || !assets.contains_key(s(&source["assetDigest"]))
            {
                return Err(invalid("导入来源记录无效"));
            }
            let nodes = source["nodes"]
                .as_object()
                .filter(|m| m.len() <= 1000)
                .ok_or_else(|| invalid("导入来源记录无效"))?;
            for (key, row) in nodes {
                let path = array(&row["path"]);
                if !token(key)
                    || !token(s(&row["entityId"]))
                    || row["nodeIndex"].as_u64().is_none_or(|i| i >= 10000)
                    || !row["path"].is_array()
                    || path.len() > 128
                    || path.iter().any(|s| !name(s, 200))
                    || !row["baseline"].is_object()
                {
                    return Err(invalid("导入节点映射无效"));
                }
            }
        }
    }
    let mut ids = HashMap::new();
    for e in entities {
        let id = s(&e["id"]);
        let title = s(&e["name"]);
        if !token(id)
            || ids.insert(id, e).is_some()
            || !name(&e["name"], 100)
            || !matches!(
                s(&e["kind"]),
                "decoration"
                    | "obstacle"
                    | "agent"
                    | "warehouse"
                    | "site"
                    | "sensor"
                    | "risk"
                    | "terrain"
                    | "waypoint"
                    | "group"
            )
        {
            return Err(invalid("对象类型、名称或 ID 无效"));
        }
        if !numeric(&e["position"], 3)
            || !numeric(&e["size"], 3)
            || array(&e["size"]).iter().any(|v| n(v) <= 0. || n(v) > 1000.)
            || e["rotation"]
                .as_f64()
                .is_none_or(|v| v.abs() > std::f64::consts::TAU)
        {
            return Err(invalid(&format!("对象位置、尺寸或朝向无效：{title}")));
        }
        if e.get("assetId").is_some_and(|v| !assets.contains_key(s(v))) {
            return Err(invalid(&format!("对象引用的资产不存在：{title}")));
        }
        if e.get("parentId").is_some_and(|v| !token(s(v))) {
            return Err(invalid("对象父级 ID 无效"));
        }
        if e.get("visual").is_some_and(|v| {
            !e["assetId"].is_string()
                || v["nodeIndex"].as_u64().is_none_or(|n| n >= 10000)
                || !affine(&v["matrix"])
        }) {
            return Err(invalid(&format!("节点模型引用或变换无效：{title}")));
        }
        if let Some(source) = e.get("importSource") {
            let key = s(&source["key"]);
            let source = s(&source["sourceId"]);
            if !token(key) || !token(source) {
                return Err(invalid("对象导入来源无效"));
            }
            if d["importSources"][source]["nodes"][key]["entityId"] != id {
                return Err(invalid("对象导入来源未登记"));
            }
        }
        if e.get("templateSource")
            .is_some_and(|v| !hex_id(s(&v["digest"])))
        {
            return Err(invalid("对象模板版本引用无效"));
        }
        if e.get("config").is_some_and(|v| !v.is_object()) {
            return Err(invalid("对象参数无效"));
        }
    }
    for e in entities {
        let mut parent = e;
        let mut depth = 0;
        while let Some(id) = parent["parentId"].as_str() {
            depth += 1;
            if depth > 128 || e["id"] == id {
                return Err(invalid("对象层级存在循环或过深"));
            }
            parent = ids.get(id).ok_or_else(|| invalid("对象父级不存在"))?;
        }
    }
    training(d, &ids)
}
pub fn config(e: &Value) -> Value {
    let mut obj = e["config"].as_object().cloned().unwrap_or_default();
    obj.remove("count");
    obj.remove("spawns");
    Value::Object(obj)
}
pub fn template(input: &Value) -> Api<String> {
    safe(input, 0)?;
    if encode(input).len() > 2 << 20 {
        return Err(invalid("对象模板文本超过 2 MiB"));
    }
    if input["format"] != "3dbox-object-template-v1"
        || !name(&input["name"], 100)
        || s(&input["name"]).trim().is_empty()
        || array(&input["entities"]).is_empty()
        || !input["tasks"].is_array()
        || !input["assets"].is_object()
    {
        return Err(invalid("对象模板格式或名称无效"));
    }
    let d = json!({"format":V2,"id":"template-check","name":"模板","world":{"worldSize":100},"entities":input["entities"],"tasks":input["tasks"],"assets":input["assets"]});
    validate(&d)?;
    let mut ids = HashSet::new();
    let mut used = HashSet::new();
    let mut roles = HashMap::new();
    for e in array(&d["entities"]) {
        ids.insert(s(&e["id"]));
        if e.get("importSource").is_some()
            || e.get("templateSource").is_some()
            || e["randomSpawn"] == true
        {
            return Err(invalid("模板不能携带活动导入来源或随机出生"));
        }
        if let Some(id) = e["assetId"].as_str() {
            used.insert(id);
        }
        if e["kind"] == "agent" {
            let role = s(&e["config"]["role"]);
            if !token(role) {
                return Err(invalid("模板设备缺少合法类型"));
            }
            let spec = canonical(&config(e));
            if let Some(other) = roles.insert(role, spec.clone()) {
                if other != spec {
                    return Err(invalid("模板中同一设备类型的参数必须一致"));
                }
            }
        }
    }
    if used.len() != d["assets"].as_object().unwrap().len() {
        return Err(invalid("模板包含未使用的模型资源"));
    }
    let mut tasks = HashMap::new();
    for task in array(&d["tasks"]) {
        if tasks.insert(s(&task["id"]), task).is_some()
            || !ids.contains(s(&task["targetEntityId"]))
            || !task["dependsOn"].is_array()
        {
            return Err(invalid("模板任务必须绑定内部对象且 ID 唯一"));
        }
    }
    let mut done = HashSet::new();
    while done.len() < tasks.len() {
        let previous = done.len();
        for (&key, t) in &tasks {
            let deps = array(&t["dependsOn"]);
            if deps.iter().any(|dep| !tasks.contains_key(s(dep))) {
                return Err(invalid("模板任务依赖模板以外的任务"));
            }
            if deps.iter().all(|dep| done.contains(s(dep))) {
                done.insert(key);
            }
        }
        if done.len() == previous {
            return Err(invalid("模板任务依赖存在循环"));
        }
    }
    Ok(hash(canonical(input)))
}
fn training(d: &Value, ids: &HashMap<&str, &Value>) -> Api<()> {
    let malformed = || invalid("场景训练配置格式无效");
    if d.get("trainingRoutes")
        .is_some_and(|v| !v.is_array() || d.get("droneTraining").is_none())
    {
        return Err(invalid("训练路线列表无效"));
    }
    let mut routes = HashSet::new();
    let mut names = HashSet::new();
    for t in d
        .get("droneTraining")
        .into_iter()
        .chain(array(&d["trainingRoutes"]))
    {
        let key = s(&t["courseId"]);
        if !t.is_object() || !routes.insert(key) {
            return Err(invalid("训练路线标识无效或重复"));
        }
        let name = t["routeName"].as_str().unwrap_or("路线 1");
        if name.trim() != name
            || name.is_empty()
            || name.encode_utf16().count() > 40
            || !names.insert(name)
        {
            return Err(invalid("路线名称须为 1–40 个字符且不能重复"));
        }
        let start = t["startEntityId"].as_str().ok_or_else(malformed)?;
        let finish = t["finishEntityId"].as_str().ok_or_else(malformed)?;
        if t["format"] != "3dbox-scene-training-v1"
            || !course_id(key)
            || !t["gates"].is_array()
            || array(&t["gates"]).len() > 64
            || [
                "ceiling",
                "finishRadius",
                "takeoffHeight",
                "timeLimitSeconds",
                "countdownSeconds",
            ]
            .iter()
            .any(|&k| !t[k].is_number())
            || ["radius", "maxSpeed", "maxAcceleration", "maxYawRate"]
                .iter()
                .any(|&k| !t["drone"][k].is_number())
        {
            return Err(malformed());
        }
        let mut references = vec![start, finish];
        for gate in array(&t["gates"]) {
            let id = s(&gate["entityId"]);
            if !token(id)
                || !matches!(
                    s(&gate["shape"]),
                    "circle" | "square" | "diamond" | "hexagon"
                )
                || !numeric(&gate["clearance"], 2)
                || gate.get("suspensionHeight").is_some_and(|v| !v.is_number())
                || gate.get("centerOffset").is_some_and(|v| {
                    !numeric(v, 3) || array(v).iter().any(|n| n.as_f64().unwrap().abs() > 1000.)
                })
            {
                return Err(malformed());
            }
            references.push(id)
        }
        training_options(t)?;
        if references
            .iter()
            .any(|&id| !id.is_empty() && !ids.contains_key(id))
        {
            return Err(invalid("场景训练引用的对象不存在，请先解除课程引用"));
        }
    }
    Ok(())
}
pub fn course_id(id: &str) -> bool {
    id.strip_prefix("custom-").is_some_and(|suffix| {
        (32..=40).contains(&suffix.len())
            && suffix
                .bytes()
                .all(|c| c == b'-' || c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    })
}
pub fn training_options(t: &Value) -> Api<()> {
    let invalid_option = || invalid("训练扩展配置无效，请检查导航、飞行模型和传感器参数");
    if t.get("navigation").is_some_and(|v| v != "astar-3d-v1")
        || t.get("flightModel")
            .is_some_and(|v| v != "multirotor-dynamics-v1")
    {
        return Err(invalid_option());
    }
    if let Some(sensors) = t.get("sensors") {
        let within =
            |k: &str, l: f64, h: f64| sensors[k].as_f64().is_some_and(|n| (l..=h).contains(&n));
        let integer =
            |k: &str, l: u64, h: u64| sensors[k].as_u64().is_some_and(|n| (l..=h).contains(&n));
        if sensors["format"] != "3dbox-drone-sensors-v1"
            || sensors.as_object().is_none_or(|v| v.len() != 14)
            || !integer("seed", 0, u32::MAX as u64)
            || !numeric(&sensors["resolution"], 2)
            || array(&sensors["resolution"])
                .iter()
                .any(|v| !(16..=160).contains(&u(v)))
            || !within("fov", 30., 120.)
            || !within("range", 1., 100.)
            || !numeric(&sensors["mount"], 3)
            || array(&sensors["mount"]).iter().any(|v| n(v).abs() > 1.)
            || !within("yaw", -180., 180.)
            || !within("pitch", -80., 80.)
            || !integer("updateEveryTicks", 1, 100)
            || !integer("latencyTicks", 0, 100)
            || !within("dropProbability", 0., 0.95)
            || !within("positionNoise", 0., 2.)
            || !within("depthNoise", 0., 1.)
            || !within("rgbNoise", 0., 32.)
        {
            return Err(invalid_option());
        }
    }
    if let Some(difficulty) = t.get("difficulty").filter(|v| *v != "custom") {
        let settings = match s(difficulty) {
            "relaxed-v1" => [2., 4., 1.2, 240.],
            "standard-v1" => [4., 6., 1.8, 180.],
            "challenge-v1" => [6., 10., 2.4, 120.],
            _ => [f64::NAN; 4],
        };
        if settings
            != [
                n(&t["drone"]["maxSpeed"]),
                n(&t["drone"]["maxAcceleration"]),
                n(&t["drone"]["maxYawRate"]),
                n(&t["timeLimitSeconds"]),
            ]
        {
            return Err(invalid(
                "难度标签与飞行参数不匹配，请重新选择难度或改为自定义参数",
            ));
        }
    }
    if let Some(rule) = t.get("scoring") {
        if rule["format"] != "3dbox-drone-scoring-v1"
            || rule["id"] != "elapsed-collision-v1"
            || rule["collisionPenaltySeconds"]
                .as_u64()
                .is_none_or(|v| v > 60)
            || rule.as_object().is_none_or(|v| v.len() != 3)
        {
            return Err(invalid("计分规则无效：每次碰撞加时须为 0–60 秒的整数"));
        }
    }
    Ok(())
}
