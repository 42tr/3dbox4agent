use serde_json::{json, Value};
use std::sync::LazyLock;

// The older editor presets are stored together, while published scenarios
// are also read directly by external tools and Control.
pub static BUILTINS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    let mut scenes: Vec<Value> =
        serde_json::from_str(include_str!("../../world/scenes/builtins.json")).unwrap();
    for file in [
        include_str!("../../world/scenes/garden-maze.json"),
        include_str!("../../world/scenes/industrial-park-v2.json"),
        include_str!("../../world/scenes/industrial-park-contention-v1.json"),
        include_str!("../../world/scenes/shore-rescue.json"),
        include_str!("../../world/scenes/shore-echelons.json"),
        include_str!("../../world/scenes/shore-sea-state.json"),
        include_str!("../../world/scenes/shore-surface.json"),
    ] {
        scenes.push(serde_json::from_str(file).unwrap())
    }
    scenes
});
fn keep(value: &mut Value, allowed: &[&str]) {
    if let Some(obj) = value.as_object_mut() {
        obj.retain(|k, _| allowed.contains(&k.as_str()))
    }
}
fn fields(parent: &mut Value, key: &str, allowed: &[&str]) {
    if let Some(items) = parent.get_mut(key).and_then(Value::as_array_mut) {
        for item in items {
            keep(item, allowed)
        }
    }
}
/// Match the public scene format. Runtime-only data is never accepted in a
/// supplied scene, and the normalized data is what gets hashed and archived.
pub fn normalize(mut scene: Value) -> Result<Value, &'static str> {
    keep(
        &mut scene,
        &[
            "id",
            "name",
            "worldSize",
            "echelons",
            "taskFlow",
            "sensorRange",
            "surfaceDomain",
            "constructionSites",
            "materials",
            "heightfield",
            "navigation",
            "riskNavigation",
            "riskZones",
            "terrain",
            "fixedSensors",
            "communication",
            "resource",
            "obstacles",
            "agents",
            "tasks",
        ],
    );
    fields(&mut scene, "riskZones", &["id", "name", "x", "y", "w", "h"]);
    fields(
        &mut scene,
        "terrain",
        &[
            "id",
            "name",
            "x",
            "y",
            "w",
            "h",
            "speedFactor",
            "energyFactor",
        ],
    );
    fields(
        &mut scene,
        "fixedSensors",
        &["id", "name", "x", "y", "height", "range", "interval"],
    );
    fields(
        &mut scene,
        "obstacles",
        &["id", "x", "y", "w", "h", "height"],
    );
    fields(
        &mut scene,
        "constructionSites",
        &["id", "name", "obstacleId"],
    );
    fields(&mut scene, "echelons", &["id", "name", "taskIds"]);
    fields(
        &mut scene,
        "tasks",
        &[
            "id",
            "behavior",
            "name",
            "role",
            "capability",
            "target",
            "duration",
            "dependsOn",
            "buildSite",
            "materialCost",
            "priority",
            "deadline",
        ],
    );
    fields(
        &mut scene,
        "agents",
        &[
            "recoverableFault",
            "rescue",
            "spawnArea",
            "spawns",
            "operatingEnergyPerTick",
            "role",
            "label",
            "count",
            "capabilities",
            "speed",
            "mobility",
            "deployableRelay",
            "camera",
            "sensorRange",
            "communicationRange",
            "communicationBytesPerTick",
            "moveEnergyPerUnit",
            "workEnergyPerTick",
            "thermal",
        ],
    );
    if let Some(agents) = scene.get_mut("agents").and_then(Value::as_array_mut) {
        for a in agents {
            fields(a, "spawns", &["id", "x", "y", "heading"]);
            if let Some(camera) = a.get_mut("camera") {
                keep(
                    camera,
                    &[
                        "enabled",
                        "mount",
                        "yaw",
                        "pitch",
                        "fov",
                        "range",
                        "updateTicks",
                        "resolution",
                    ],
                )
            }
        }
    }
    if let Some(r) = scene.get_mut("resource") {
        keep(r, &["warehouse", "site"])
    }
    if let Some(h) = scene.get_mut("heightfield").and_then(Value::as_object_mut) {
        h.entry("maxSlopeDegrees").or_insert(json!(20));
    }
    if let Some(c) = scene.get_mut("communication") {
        keep(
            c,
            &[
                "range",
                "delay",
                "lossRate",
                "ttl",
                "maxPerTick",
                "maxBytes",
                "lineOfSight",
                "bytesPerTick",
                "statusInterval",
                "statusMaxAge",
                "decisionMaxAge",
            ],
        )
    }
    let c = scene
        .get_mut("communication")
        .and_then(Value::as_object_mut)
        .ok_or("invalid communication config")?;
    for (k, v) in [
        ("statusInterval", 5),
        ("statusMaxAge", 20),
        ("decisionMaxAge", 5),
    ] {
        c.entry(k).or_insert(json!(v));
    }
    Ok(scene)
}

pub fn scene(input: &Value) -> Result<Value, &'static str> {
    let id = input["sceneId"].as_str().unwrap_or("industrial-park-v1");
    let mut scene = match input.get("scene") {
        Some(s) if input.get("sceneId").is_some() && s["id"] != input["sceneId"] => {
            return Err("scene_id_mismatch")
        }
        Some(s) => normalize(s.clone())?,
        None => BUILTINS
            .iter()
            .find(|s| s["id"] == id)
            .ok_or("unknown scene")?
            .clone(),
    };
    let c = scene
        .get_mut("communication")
        .and_then(Value::as_object_mut)
        .ok_or("invalid communication config")?;
    for (k, v) in [
        ("statusInterval", 5),
        ("statusMaxAge", 20),
        ("decisionMaxAge", 5),
    ] {
        c.entry(k).or_insert(json!(v));
    }
    match input["linkProfile"].as_str().unwrap_or("default") {
        "long" => {
            for (k, v) in [
                ("delay", 12),
                ("ttl", 40),
                ("statusInterval", 10),
                ("statusMaxAge", 60),
                ("decisionMaxAge", 40),
            ] {
                c.insert(k.into(), json!(v));
            }
        }
        "default" => (),
        _ => return Err("unknown link profile"),
    }
    Ok(scene)
}

#[cfg(test)]
mod tests {
    use super::*;
    use box_physics::Simulation;
    #[test]
    fn all_scenarios_step_observe_and_restore() {
        assert_eq!(BUILTINS.len(), 25);
        for template in BUILTINS.iter() {
            let scene = scene(&json!({"sceneId":template["id"]})).unwrap();
            for config in [
                json!({}),
                json!({"physicsMode":"rapier","sensorMode":"rapier","dispatchMode":"networked_reported"}),
            ] {
                let mut sim = Simulation::create(&scene, &config)
                    .unwrap_or_else(|e| panic!("{} {config}: {e}", scene["id"]));
                let mut initial = sim.snapshot().unwrap();
                let id = initial["agents"][0]["id"].as_str().unwrap().to_owned();
                assert_eq!(sim.agent_observation(&id).unwrap()["tick"], 0);
                sim.step().unwrap();
                assert_eq!(sim.coordinator_observation().unwrap()["tick"], 1);
                let prefix = initial["events"].as_array_mut().unwrap();
                let w = sim.snapshot_reusing_events(prefix).unwrap();
                assert!(prefix.is_empty());
                assert_eq!(w, sim.snapshot().unwrap());
                let mut forged = vec![json!({"seq":0})];
                assert!(sim.snapshot_reusing_events(&mut forged).is_err());
                assert_eq!(forged, vec![json!({"seq":0})]);
                let mut fork = Simulation::restore(&w)
                    .unwrap_or_else(|e| panic!("{} {config}: {e}", scene["id"]));
                fork.step().unwrap();
                sim.step().unwrap();
                assert_eq!(
                    fork.snapshot().unwrap(),
                    sim.snapshot().unwrap(),
                    "{} {config}",
                    scene["id"]
                );
            }
        }
    }
}
