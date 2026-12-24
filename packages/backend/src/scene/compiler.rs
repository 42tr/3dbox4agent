//! Compile editor documents into the portable World and presentation formats.
use super::document::{self, invalid, COMPILER, V2};
use crate::{common::*, scenes};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
fn bounds(entity: &Value) -> Value {
    let size = &entity["size"];
    let pos = &entity["position"];
    let (sin, cos) = n(&entity["rotation"]).sin_cos();
    let (s, c) = (sin.abs(), cos.abs());
    let w = n(&size[0]) * c + n(&size[2]) * s;
    let h = n(&size[0]) * s + n(&size[2]) * c;
    json!({"x":n(&pos[0])-w/2.,"y":n(&pos[2])-h/2.,"w":w,"h":h,"height":size[1]})
}
fn add(issues: &mut Vec<Value>, severity: &str, code: &str, message: impl Into<String>, id: &str) {
    let mut issue = json!({"severity":severity,"code":code,"message":message.into()});
    if !id.is_empty() {
        issue["entityId"] = id.into()
    }
    issues.push(issue)
}
fn push(scene: &mut Value, key: &str, v: Value) -> Api<()> {
    if scene[key].is_null() {
        scene[key] = json!([])
    }
    scene[key]
        .as_array_mut()
        .ok_or_else(|| invalid("场景配置列表无效"))?
        .push(v);
    Ok(())
}
pub fn compile(d: &Value, publish: bool) -> Api<Value> {
    document::validate(d)?;
    let mut w = d["world"].clone();
    extend(
        &mut w,
        json!({"id":d["id"],"name":d["name"],"obstacles":[],"agents":[],"tasks":[]}),
    );
    let entities = array(&d["entities"]);
    let index: HashMap<_, _> = entities.iter().map(|e| (s(&e["id"]), e)).collect();
    let moving = |item: &Value| {
        let mut e = index[s(&item["id"])];
        loop {
            if e["kind"] == "agent" {
                return true;
            }
            let Some(parent) = e["parentId"].as_str() else {
                return false;
            };
            e = index[parent];
        }
    };
    let mut issues = vec![];
    let mut mapping = json!({});
    let mut groups: Vec<(Value, Vec<&Value>)> = vec![];
    let size = n(&w["worldSize"]);
    for e in entities {
        let id = s(&e["id"]);
        let kind = s(&e["kind"]);
        let name = s(&e["name"]);
        let pos = &e["position"];
        let x = n(&pos[0]);
        let y = n(&pos[2]);
        let params = &e["config"];
        let mut ids = Vec::new();
        if matches!(
            kind,
            "obstacle" | "warehouse" | "site" | "sensor" | "risk" | "terrain"
        ) && moving(e)
        {
            add(
                &mut issues,
                "error",
                "moving_semantic_child",
                format!("移动设备下仅支持装饰、组和作业锚点，请将该仿真对象移到独立父级：{name}"),
                id,
            )
        }
        match kind {
            "obstacle" => {
                if n(&pos[1]) != 0. {
                    add(
                        &mut issues,
                        "error",
                        "floating_obstacle",
                        format!("障碍设施需要贴地：{name}"),
                        id,
                    )
                }
                let mut b = bounds(e);
                b["id"] = id.into();
                push(&mut w, "obstacles", b)?;
                ids.push(id);
                if (n(&e["rotation"]) * 2.).sin().abs() > 0.00001 {
                    add(
                        &mut issues,
                        "warning",
                        "conservative_bounds",
                        format!("旋转后的障碍使用外接矩形：{name}"),
                        id,
                    )
                }
            }
            "agent" => {
                let spec = document::config(e);
                let role = s(&spec["role"]);
                if !document::token(role) {
                    add(
                        &mut issues,
                        "error",
                        "missing_role",
                        format!("设备缺少合法类型：{name}"),
                        id,
                    )
                } else {
                    if let Some((config, group)) =
                        groups.iter_mut().find(|(cfg, _)| cfg["role"] == role)
                    {
                        if canonical(config) != canonical(&spec) {
                            add(
                                &mut issues,
                                "error",
                                "role_config_mismatch",
                                format!("同一类型设备参数应一致，或更换类型名称：{name}"),
                                id,
                            )
                        }
                        group.push(e);
                    } else {
                        groups.push((spec, vec![e]))
                    }
                    ids.push(id)
                }
            }
            "warehouse" | "site" => {
                if entities.iter().filter(|e| e["kind"] == kind).count() > 1 {
                    let label = if kind == "warehouse" {
                        "仓储点"
                    } else {
                        "作业点"
                    };
                    add(
                        &mut issues,
                        "error",
                        "duplicate_resource",
                        format!("当前运行配置仅支持一个{label}"),
                        id,
                    )
                }
                if !w["resource"].is_null() && !w["resource"].is_object() {
                    return Err(invalid("场景资源无效"));
                }
                w["resource"][kind] = json!([pos[0], pos[2]]);
            }
            "sensor" => {
                push(
                    &mut w,
                    "fixedSensors",
                    json!({"id":id,"name":name,"x":pos[0],"y":pos[2],"height":e["size"][1],"range":params.get("range").cloned().unwrap_or(json!(30)),"interval":params.get("interval").cloned().unwrap_or(json!(10))}),
                )?;
                ids.push(id);
            }
            "risk" | "terrain" => {
                let mut zone = select(&bounds(e), &["x", "y", "w", "h"]);
                extend(&mut zone, select(e, &["id", "name"]));
                if kind == "terrain" {
                    zone["speedFactor"] = params.get("speedFactor").cloned().unwrap_or(json!(0.7));
                    zone["energyFactor"] =
                        params.get("energyFactor").cloned().unwrap_or(json!(1.2));
                }
                push(
                    &mut w,
                    if kind == "terrain" {
                        "terrain"
                    } else {
                        "riskZones"
                    },
                    zone,
                )?;
                ids.push(id);
            }
            _ => (),
        }
        if x < 0. || y < 0. || x > size || y > size {
            add(
                &mut issues,
                "warning",
                "outside_world",
                format!("对象位于世界边界外：{name}"),
                id,
            )
        }
        mapping[id] = json!({"kind":kind,"runtimeIds":ids});
    }
    for (mut config, group) in groups {
        config["count"] = group.len().into();
        if group.iter().all(|e| e["randomSpawn"] == true) {
            for (i, e) in group.iter().enumerate() {
                mapping[s(&e["id"])]["runtimeIds"] =
                    json!([format!("{}-{}", s(&config["role"]), i + 1)])
            }
        } else {
            config["spawns"]=group.iter().map(|e|json!({"id":e["id"],"x":e["position"][0],"y":e["position"][2],"heading":e["rotation"]})).collect();
        }
        push(&mut w, "agents", config)?
    }
    if let Some(nodes) = w.get_mut("taskFlow").and_then(|f| f["nodes"].as_array_mut()) {
        for node in nodes {
            let name = s(&node["name"]).to_owned();
            let Some(conditions) = node.get_mut("conditions").and_then(Value::as_array_mut) else { continue };
            for condition in conditions {
                if let Some(id) = condition["agentId"].as_str() {
                    if mapping[id]["kind"] == "agent" {
                        condition["agentId"] = mapping[id]["runtimeIds"][0].clone();
                    } else {
                        add(&mut issues, "error", "missing_flow_agent", format!("请为「{name}」选择场景中的设备"), "");
                    }
                }
                if condition["kind"] != "near" { continue }
                if let Some(target) = condition.as_object_mut().and_then(|obj| obj.remove("targetEntityId")) {
                    if let Some(e) = index.get(s(&target)).filter(|e| !moving(e)) {
                        condition["x"] = e["position"][0].clone();
                        condition["z"] = e["position"][2].clone();
                    } else {
                        add(&mut issues, "error", "missing_flow_anchor", format!("请为「{name}」选择静态区域中心"), "");
                    }
                }
            }
        }
    }
    let mut task_ids = HashSet::new();
    for task in array(&d["tasks"]) {
        if !task_ids.insert(s(&task["id"])) {
            add(
                &mut issues,
                "error",
                "task_identity",
                "任务 ID 无效或重复",
                "",
            )
        }
        let mut runtime = task.clone();
        if let Some(target) = runtime.as_object_mut().unwrap().remove("targetEntityId") {
            let name = s(&task["name"]);
            let id = s(&target);
            let Some(entity) = index.get(id) else {
                add(
                    &mut issues,
                    "error",
                    "missing_task_target",
                    format!("任务引用的目标不存在：{name}"),
                    id,
                );
                continue;
            };
            if moving(entity) {
                add(
                    &mut issues,
                    "error",
                    "moving_task_target",
                    format!("任务目标需要静态作业锚点，不能绑定移动设备或其子节点：{name}"),
                    id,
                )
            }
            runtime["target"] = json!([entity["position"][0], entity["position"][2]])
        }
        push(&mut w, "tasks", runtime)?;
    }
    let world = scenes::normalize(w).map_err(invalid)?;
    let defaults = select(&d["runtimeDefaults"], &["seed", "policy"]);
    if let Err(e) = box_physics::Simulation::create(&world, &defaults) {
        add(&mut issues, "error", "world_invalid", e.to_string(), "")
    }
    if encode(&world).len() > 60000 {
        add(
            &mut issues,
            "error",
            "world_too_large",
            "编译后的仿真配置超过 60,000 字节",
            "",
        )
    }
    if !publish {
        return Ok(issues.into());
    }
    let errors: Vec<_> = issues
        .iter()
        .filter(|v| v["severity"] == "error")
        .map(|v| s(&v["message"]))
        .collect();
    if !errors.is_empty() {
        return Err(invalid(&errors.join("；")).with("issues", issues));
    }
    let mut release = json!({"compiler":COMPILER,"document":d,"world":world,"presentation":{"mode":"generic","worldSize":d["world"]["worldSize"],"assets":d["assets"],"entities":entities},"mapping":mapping});
    let digest = hash(canonical(&release));
    let mut assets: Vec<_> = d["assets"].as_object().unwrap().keys().collect();
    assets.sort_unstable();
    let required: Vec<_> = array(&world["agents"])
        .iter()
        .any(|a| a["spawns"].is_array())
        .then_some("explicit-agent-spawns")
        .into_iter()
        .chain(world.get("taskFlow").map(|_| "task-flow-v1"))
        .collect();
    let viewer = if d["format"] == V2 {
        vec!["gltf-node-visuals-v1", "scene-hierarchy-v1"]
    } else {
        vec![]
    };
    release["manifest"] = json!({"format":"3dbox-scene-release-v1","compiler":COMPILER,"worldDigest":hash(canonical(&world)),"releaseDigest":digest,"requiredFeatures":required,"viewerFeatures":viewer,"assetDigests":assets});
    release["issues"] = issues.into();
    release["id"] = digest.into();
    Ok(release)
}
pub fn runtime(release: &Value) -> Api<Value> {
    let content = select(
        release,
        &["compiler", "document", "world", "presentation", "mapping"],
    );
    let text = canonical(&content);
    let world = canonical(&release["world"]);
    let manifest = &release["manifest"];
    if release["id"] != hash(&text) || manifest["worldDigest"] != hash(&world) {
        return Err(invalid("场景发布版本摘要不匹配"));
    }
    Ok(
        json!({"format":"3dbox-scene-runtime-v1","sceneId":release["document"]["id"],"releaseId":release["id"],"worldDigest":manifest["worldDigest"],
      "compiler":release["compiler"],"requiredFeatures":manifest["requiredFeatures"],"viewerFeatures":array(&manifest["viewerFeatures"]),
      "releaseJSON":String::from_utf8(text).unwrap(),"worldJSON":String::from_utf8(world).unwrap()}),
    )
}
