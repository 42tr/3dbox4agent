//! Live geometry changes have two independent preconditions: the world
//! revision, and the version of the obstacle set used by the editing client.
use super::*;
use crate::scene::document::token as valid_token;
use std::collections::HashSet;

fn valid_block(b: &Value, size: f64) -> bool {
    b.as_object().is_some_and(|m| m.len() == 6)
        && valid_token(s(&b["id"]))
        && ["x", "y", "w", "h", "height"]
            .iter()
            .all(|&k| b[k].is_number())
        && n(&b["x"]) >= 0.
        && n(&b["y"]) >= 0.
        && n(&b["w"]) >= 0.1
        && n(&b["h"]) >= 0.1
        && (0.1..=1000.).contains(&n(&b["height"]))
        && n(&b["x"]) + n(&b["w"]) <= size
        && n(&b["y"]) + n(&b["h"]) <= size
}
fn valid(input: &Value, size: f64) -> bool {
    let mut ids = HashSet::new();
    let operations = array(&input["operations"]);
    input.as_object().is_some_and(|m| m.len() == 4)
        && valid_token(s(&input["requestId"]))
        && ["expectedRevision", "expectedGeometryRevision"]
            .iter()
            .all(|&k| input[k].as_u64().is_some_and(|v| v < 1 << 53))
        && (1..=8).contains(&operations.len())
        && operations.iter().all(|op| {
            let id = s(&op["id"]);
            valid_token(id)
                && ids.insert(id)
                && op.as_object().is_some_and(|m| match s(&op["op"]) {
                    "remove" => m.len() == 2,
                    "add" | "replace" => {
                        m.len() == 3
                            && op["obstacle"]["id"] == id
                            && valid_block(&op["obstacle"], size)
                    }
                    _ => false,
                })
        })
}
fn inside(b: &Value, x: f64, y: f64, r: f64) -> bool {
    let (x0, y0) = (n(&b["x"]), n(&b["y"]));
    x >= x0 - r && x <= x0 + n(&b["w"]) + r && y >= y0 - r && y <= y0 + n(&b["h"]) + r
}
fn prepare(w: &Value, ops: &[Value], size: f64) -> Api<Vec<Value>> {
    let old = array(&w["obstacles"]);
    let agents = array(&w["agents"]);
    if w["done"] == true {
        return Err(conflict("world_finished"));
    }
    if ["heightfield", "surfaceDomain", "construction"]
        .iter()
        .any(|&k| !w[k].is_null())
        || matches!(
            s(&w["sceneId"]),
            "industrial-park-v2" | "industrial-park-contention-v1"
        )
    {
        return Err(conflict("geometry_profile_unsupported"));
    }
    if array(&w["actions"])
        .iter()
        .any(|a| matches!(s(&a["status"]), "pending" | "accepted"))
        || array(&w["communication"]["dispatchQueue"])
            .iter()
            .any(|d| d.get("status").is_none() || d["status"] == "pending")
        || agents.iter().any(|a| {
            !a["roadblockWait"].is_null()
                || a["taskNeedsRoute"] == true
                || matches!(s(&a["status"]), "assigned" | "working" | "manual")
                    && (a["role"] == "drone" || matches!(camera::mobility(a), "air" | "water"))
        })
    {
        return Err(conflict("geometry_action_in_progress"));
    }
    let mut next = old.to_vec();
    for op in ops {
        let pos = next.iter().position(|b| b["id"] == op["id"]);
        match (s(&op["op"]), pos) {
            ("add", None) => next.push(op["obstacle"].clone()),
            ("add", Some(_)) => return Err(conflict("obstacle_id_exists")),
            (_, None) => return Err(conflict("unknown_obstacle")),
            ("remove", Some(i)) => {
                next.remove(i);
            }
            (_, Some(i)) => next[i] = op["obstacle"].clone(),
        }
    }
    if next.len() > 64 {
        return Err(conflict("obstacle_limit"));
    }
    if next.iter().any(|b| !valid_block(b, size)) {
        return Err(conflict("invalid_geometry_edit"));
    }
    if canonical(&Value::Array(next.clone())) == canonical(&w["obstacles"]) {
        return Err(conflict("geometry_unchanged"));
    }
    let protected = |b: &Value| {
        array(&w["tasks"])
            .iter()
            .map(|t| &t["target"])
            .chain([
                &w["chargingStation"],
                &w["part"]["site"],
                &w["part"]["position"],
            ])
            .any(|v| v.is_array() && inside(b, n(&v[0]), n(&v[1]), 0.))
            || array(&w["fixedSensors"])
                .iter()
                .any(|v| inside(b, n(&v["x"]), n(&v["y"]), 0.))
    };
    for op in ops {
        if old
            .iter()
            .find(|b| b["id"] == op["id"])
            .is_some_and(protected)
        {
            return Err(
                conflict("geometry_obstacle_referenced").with("obstacleId", op["id"].clone())
            );
        }
        if op.get("obstacle").is_some_and(protected) {
            return Err(conflict("geometry_blocks_target").with("obstacleId", op["id"].clone()));
        }
    }
    for a in agents {
        let (x, y) = (n(&a["x"]), n(&a["y"]));
        for b in ops.iter().filter_map(|op| op.get("obstacle")) {
            let occupied = if camera::mobility(a) == "air" {
                let z = a["flightZ"].as_f64().unwrap_or(16.);
                (-0.8..=n(&b["height"]) + 0.8).contains(&z) && inside(b, x, y, 0.8)
            } else {
                x < 2. || y < 2. || x > size - 2. || y > size - 2. || inside(b, x, y, 2.)
            };
            if occupied {
                return Err(conflict("geometry_agent_occupied").with("agentId", a["id"].clone()));
            }
        }
    }
    Ok(next)
}
fn failed(e: box_physics::SimulationError) -> ApiError {
    tracing::error!(%e,"geometry transaction failed");
    err(503, "geometry_transaction_failed").with("rollbackRestored", true)
}
impl Session {
    pub(super) fn geometry(&mut self, input: &Value, preview: bool) -> Api {
        let size = self.world["worldSize"].as_f64().unwrap_or(100.);
        if !valid(input, size) {
            return Err(bad("invalid_geometry_edit"));
        }
        let key = s(&input["requestId"]);
        let signature = hash(canonical(input));
        if let Some((prior, receipt)) = self.edits.get(key) {
            if preview || *prior != signature {
                return Err(conflict("geometry_request_conflict"));
            }
            return Ok(self.state_with(json!({"receipt":receipt,"duplicate":true})));
        }
        let history = &self.world["geometryEdits"];
        let mut edits = array(&history["edits"]).to_vec();
        if edits.iter().any(|e| e["requestId"] == key) {
            return Err(conflict("geometry_request_conflict"));
        }
        if self.running {
            return Err(conflict("world_running"));
        }
        if input["expectedRevision"] != self.revision {
            return Err(conflict("world_revision_changed"));
        }
        if self.sim.done() {
            return Err(conflict("world_finished"));
        }
        let revision = u(&history["revision"]);
        if input["expectedGeometryRevision"] != revision {
            return Err(conflict("geometry_revision_changed"));
        }
        if revision >= 64 {
            return Err(conflict("geometry_edit_limit"));
        }
        let obstacles = prepare(&self.world, array(&input["operations"]), size)?;
        let mut edit = input.clone();
        edit["tick"] = self.world["tick"].clone();
        edits.push(edit);
        let geometry =
            json!({"format":"3dbox-live-geometry-v1","revision":revision+1,"edits":edits});
        let event = json!({"message":"静态障碍编辑已提交","type":"info","kind":"scene_geometry_edited","requestId":key,
            "expectedRevision":self.revision,"geometryRevision":revision+1,"operations":input["operations"]});
        let (staged, result) = self
            .sim
            .stage_geometry(&self.world, &obstacles, geometry, event)
            .map_err(failed)?;
        let Some(staged) = staged else {
            return Err(ApiError(409, result));
        };
        if preview {
            return Ok(ok(
                &json!({"ok":true,"expectedRevision":self.revision,"obstacles":obstacles,"replanned":result["replanned"]}),
            ));
        }
        let world = staged.snapshot().map_err(failed)?;
        let cameras = camera::capture(&world, &Value::Null);
        let bytes: Bytes = encode(&world).into();
        let next = self.revision + 1;
        let patch = self
            .needs_delta(next)
            .then(|| delta::diff(&self.world, &world));
        let old_events = array(&self.world["events"]).len();
        if let Some(j) = &mut self.journal {
            if let Err(e) = j.append(next, &world, &bytes, patch.as_ref()) {
                self.failure = Some("journal_write_failed");
                self.set_running(false);
                return Err(err(503, "journal_write_failed")
                    .with("rollbackRestored", true)
                    .with("journalFailure", json!({"code":e.code(),"status":e.0})));
            }
        }
        self.world = world;
        self.sim = staged;
        self.cameras = cameras;
        self.revision = next;
        self.invalidate_views();
        self.push_frame(bytes, encode(&self.cameras).into());
        let receipt = json!({"requestId":key,"revision":next,"geometryRevision":revision+1,"tick":self.world["tick"],"replanned":result["replanned"]});
        self.edits.insert(key.into(), (signature, receipt.clone()));
        stream::publish(self, false, old_events, patch.as_ref());
        Ok(self.state_with(json!({"receipt":receipt,"duplicate":false})))
    }
}
