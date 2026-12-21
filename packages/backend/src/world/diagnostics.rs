use super::camera::mobility;
use crate::{common::*, scenes};
use serde_json::{json, Value};
use std::collections::HashSet;
type Point = [f64; 2];
type Rect = [f64; 4];
pub fn point(v: &Value) -> Option<Point> {
    (array(v).len() == 2).then(|| Some([v[0].as_f64()?, v[1].as_f64()?]))?
}
pub fn rect(v: &Value) -> Rect {
    ["x", "y", "w", "h"].map(|k| n(&v[k]))
}
pub fn free([x, y]: Point, blocks: &[Rect], size: f64, pad: f64) -> bool {
    (pad..=size - pad).contains(&x)
        && (pad..=size - pad).contains(&y)
        && !blocks.iter().any(|&[l, t, w, h]| {
            (l - pad..=l + w + pad).contains(&x) && (t - pad..=t + h + pad).contains(&y)
        })
}
pub fn clear(a: Point, b: Point, blocks: &[Rect], pad: f64) -> bool {
    !blocks.iter().any(|&[x, y, w, h]| {
        let (mut lo, mut hi) = (0.0_f64, 1.0_f64);
        for (p, d, min, max) in [
            (a[0], b[0] - a[0], x - pad, x + w + pad),
            (a[1], b[1] - a[1], y - pad, y + h + pad),
        ] {
            if d.abs() < 1e-10 {
                if p < min || p > max {
                    return false;
                }
            } else {
                let t = (min - p) / d;
                let u = (max - p) / d;
                lo = lo.max(t.min(u));
                hi = hi.min(t.max(u));
                if lo > hi {
                    return false;
                }
            }
        }
        true
    })
}
pub fn can_plan(scene: &Value, from: Point, to: Point) -> bool {
    let req = json!({"worldSize":scene["worldSize"].as_f64().unwrap_or(100.),"start":from,"target":to,"obstacles":scene["obstacles"],"heightfield":scene["heightfield"],"zones":[],"metric":"distance"});
    box_physics::plan_ground_route(req.to_string()).is_ok_and(|p| p != "null")
}
pub fn validate_route(scene: &Value) -> Api<()> {
    let invalid = || bad("invalid_transport_route");
    let warehouse = point(&scene["resource"]["warehouse"]).ok_or_else(invalid)?;
    let site = point(&scene["resource"]["site"]).ok_or_else(invalid)?;
    if (warehouse[0] - site[0]).hypot(warehouse[1] - site[1]) < 8. {
        return Err(invalid());
    }
    let mut expected = scenes::scene(&json!({"sceneId":"industrial-park-v2"})).map_err(bad)?;
    expected["resource"] = json!({"site":site,"warehouse":warehouse});
    for t in expected["tasks"].as_array_mut().unwrap() {
        if t["id"] != "inspect" {
            t["target"] = json!(site)
        }
    }
    for (k, code) in [
        ("agents", "invalid_transport_devices"),
        ("tasks", "invalid_transport_tasks"),
    ] {
        if canonical(&scene[k]) != canonical(&expected[k]) {
            return Err(bad(code));
        }
    }
    if canonical(scene) != canonical(&expected) {
        return Err(bad("invalid_transport_template"));
    }
    if !can_plan(scene, warehouse, site) {
        return Err(bad("transport_route_blocked"));
    }
    for (role, destination) in [("vehicle", warehouse), ("robot", site)] {
        let a = array(&scene["agents"])
            .iter()
            .find(|a| a["role"] == role)
            .ok_or_else(invalid)?;
        let [x, y, w, h] = rect(&a["spawnArea"]);
        if !can_plan(scene, [x + w / 2., y + h / 2.], destination) {
            return Err(bad("transport_route_blocked"));
        }
    }
    Ok(())
}
pub fn validate_experiment(scene: &Value, input: &Value) -> Api<Option<String>> {
    let Some(id) = input.get("experimentId") else {
        return Ok(None);
    };
    let legacy = id == "transport-interruption-v1";
    let seed = input.get("seed").map_or(42, u);
    let dispatch = input["dispatchMode"].as_str().unwrap_or("rule");
    let execution = input["executionMode"].as_str().unwrap_or("auto");
    if (if legacy {
        input.get("scene").is_some() || seed != 42
    } else {
        id != "transport-interruption-v2" || !(42..=44).contains(&seed)
    }) || scene["id"] != "industrial-park-v2"
        || input.get("physicsMode").is_some_and(|m| m != "kinematic")
        || input.get("policy").is_some_and(|p| p != "nearest")
        || input.get("linkProfile").is_some_and(|p| p != "default")
        || input["sensorMode"] == "rapier"
        || !(dispatch == "external" && execution == "agent"
            || legacy && dispatch == "rule" && execution == "auto")
    {
        return Err(bad("invalid_experiment_config"));
    }
    if input.get("scene").is_some() {
        validate_route(scene)?
    }
    Ok(Some(s(id).to_owned()))
}
fn depends(tasks: &[Value], t: &Value, key: &str) -> bool {
    let mut seen = HashSet::new();
    let mut todo = vec![t];
    while let Some(task) = todo.pop() {
        for parent in array(&task["dependsOn"]) {
            if parent == key {
                return true;
            }
            if seen.insert(s(parent).to_owned()) {
                if let Some(p) = tasks.iter().find(|p| p["id"] == *parent) {
                    todo.push(p)
                }
            }
        }
    }
    false
}
pub fn analyze(input: Value) -> Api {
    if input.get("scene").is_some() == input.get("sceneId").is_some() {
        return Err(bad("provide exactly one scene or sceneId"));
    }
    let scene = scenes::scene(&input).map_err(bad)?;
    if input["transportRoute"] == true {
        validate_route(&scene)?
    }
    box_physics::validate_scene(&scene).map_err(|e| bad(&e.to_string()))?;
    let size = scene["worldSize"].as_f64().unwrap_or(100.);
    let walls: Vec<_> = array(&scene["obstacles"]).iter().map(rect).collect();
    let mut blocks = walls.clone();
    blocks.extend(box_physics::navigation_masks(&scene, "").map_err(internal)?);
    let agents = array(&scene["agents"]);
    let tasks = array(&scene["tasks"]);
    let mut warnings = Vec::new();
    for task in tasks {
        let id = &task["id"];
        let candidates: Vec<_> = agents
            .iter()
            .filter(|a| array(&a["capabilities"]).contains(&task["capability"]))
            .collect();
        if candidates.is_empty() {
            warnings.push(
                json!({"code":"missing_capability","taskId":id,"capability":task["capability"]}),
            )
        }
        if !candidates.is_empty() && candidates.iter().all(|a| mobility(a) != "air") {
            let mut goals = vec![("target", &task["target"])];
            if task["behavior"] == "deliver" {
                goals.push(("pickup", &scene["resource"]["warehouse"]))
            }
            for &(kind, goal) in &goals {
                let p = point(goal).ok_or_else(|| bad("invalid_target"))?;
                if !free(p, &blocks, size, 2.) {
                    warnings.push(
                        json!({"code":format!("ground_{kind}_blocked"),"taskId":id,"target":goal}),
                    )
                }
            }
            if scene["surfaceDomain"].is_object() {
                for (kind, goal) in goals {
                    let p = point(goal).ok_or_else(|| bad("invalid_target"))?;
                    let possible = candidates.iter().any(|a| {
                        let mut masks = walls.clone();
                        masks.extend(
                            box_physics::navigation_masks(&scene, mobility(a)).unwrap_or_default(),
                        );
                        std::iter::once(p)
                            .chain(box_physics::approaches(p, 3.7))
                            .any(|q| free(q, &masks, size, 2.) && clear(q, p, &walls, 0.))
                    });
                    if !possible {
                        warnings.push(json!({"code":format!("surface_{kind}_unavailable"),"taskId":id,"target":goal}))
                    }
                }
            }
        }
        let needs: &[&str] = match s(&task["behavior"]) {
            "repair" => &["confirm", "deliver"],
            "verify" => &["repair"],
            _ => &[],
        };
        for &behavior in needs {
            let sources: Vec<_> = tasks.iter().filter(|t| t["behavior"] == behavior).collect();
            if sources.is_empty() {
                warnings.push(
                    json!({"code":"missing_state_source","taskId":id,"requiredBehavior":behavior}),
                )
            } else if sources.iter().all(|t| depends(tasks, t, s(id))) {
                warnings.push(json!({"code":"cyclic_state_dependency","taskId":id,"requiredBehavior":behavior,"sourceTaskIds":sources.iter().map(|t|&t["id"]).collect::<Vec<_>>()}))
            }
        }
    }
    for (behavior, name) in [("deliver", "deliveries"), ("repair", "repairs")] {
        let ids: Vec<_> = tasks
            .iter()
            .filter(|t| t["behavior"] == behavior)
            .map(|t| &t["id"])
            .collect();
        if ids.len() > 1 {
            warnings.push(json!({"code":format!("single_part_multiple_{name}"),"taskIds":ids}))
        }
    }
    let mut v = json!({"version":1,"sceneId":scene["id"],"sceneName":scene["name"],"taskCount":tasks.len(),"agentCount":agents.iter().map(|a|u(&a["count"])).sum::<u64>(),"warnings":warnings});
    if input["transportRoute"] == true {
        v["transportValidated"] = true.into()
    }
    Ok(ok(&v))
}
