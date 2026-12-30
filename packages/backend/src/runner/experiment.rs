use super::{planner, Lease};
use crate::common::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use uuid::Uuid;

struct Run<'a> {
    lease: &'a Lease,
    root: String,
    coordinates: Vec<String>,
    credentials: HashMap<String, String>,
    equipment: bool,
}
fn request_id() -> String {
    Uuid::new_v4().to_string()
}
fn injection(w: &Value, mode: &str) -> Option<Value> {
    let mut active = array(&w["tasks"])
        .iter()
        .filter(|t| t["status"] == "active");
    let agents = array(&w["agents"]);
    match mode {
        "resident" => {
            let a = agents
                .iter()
                .find(|a| a["relayState"]["deployed"] == true && a["disabled"] != true)?;
            let mut input = json!({"agentId":a["id"]});
            if a["recoverableFault"].is_object() || a["recoverableFault"] == true {
                input["expectedFaultGeneration"] = a["faultGeneration"].clone()
            }
            Some(input)
        }
        "recoverable" => {
            let t = active.next()?;
            agents
                .iter()
                .any(|a| {
                    a["id"] == t["assignee"]
                        && (a["recoverableFault"].is_object() || a["recoverableFault"] == true)
                })
                .then(|| json!({}))
        }
        "transport" => {
            let t = active.next()?;
            let id = &w["part"]["carrierId"];
            (!id.is_null()
                && active.next().is_none()
                && t["assignee"] == *id
                && agents
                    .iter()
                    .any(|a| a["id"] == *id && a["status"] == "manual"))
            .then(|| json!({}))
        }
        _ => None,
    }
}
impl Lease {
    pub async fn experiment(&self) -> Api<Value> {
        let mut state = self.open_session().await?;
        let id = s(&state["sessionId"]);
        if !uuid(id) {
            return Err(err(502, "runner_invalid_session"));
        }
        let root = format!("/runs/{}/world/sessions/{id}", self.run_id);
        let mut run = Run {
            lease: self,
            root,
            coordinates: Vec::new(),
            credentials: HashMap::new(),
            equipment: self.config["equipmentCommands"] == true,
        };
        let limit = u(&state["world"]["tick"]) + u(&self.config["maxTicks"]);
        let fault = s(&self.config["fault"]);
        let mut injected = false;
        run.enroll().await?;
        loop {
            let w = &state["world"];
            if w["done"] == true {
                let missing = fault != "none" && !injected;
                let failed = w["failed"] == true || missing;
                let reason = if missing {
                    Some("fault_not_injected")
                } else if run.equipment && failed {
                    array(&w["events"])
                        .iter()
                        .rev()
                        .find(|e| e["kind"] == "run_failed")
                        .and_then(|e| e["reason"].as_str())
                } else {
                    None
                };
                return Ok(json!({"status":if failed{"failed"}else{"completed"},"reason":reason}));
            }
            if u(&w["tick"]) >= limit {
                return Ok(json!({"status":"timeout","reason":"tick_limit"}));
            }
            if !injected {
                if let Some(input) = injection(w, fault) {
                    state = run.admin("/fault", &input).await?;
                    injected = true;
                    continue;
                }
            }
            // Assignments are revisions at the current tick. Finish all ready
            // decisions before submitting actions and advancing exactly once.
            let garden_busy = w["sceneId"] == box_physics::GARDEN_MAZE_ID
                && array(&w["tasks"]).iter().any(|t| t["status"] == "active");
            if !garden_busy
                && array(&w["tasks"]).iter().any(|t| t["status"] == "pending")
                && run.assign().await?
            {
                state = run.get("", &self.secret).await?;
                continue;
            }
            for agent in array(&w["agents"]) {
                if agent["status"] != "assigned"
                    || array(&w["actions"]).iter().any(|a| {
                        a["agentId"] == agent["id"]
                            && matches!(s(&a["status"]), "pending" | "accepted")
                    })
                {
                    continue;
                }
                run.act(s(&agent["id"])).await?;
            }
            state = run.admin("/step", &json!({"count":1})).await?;
        }
    }
}
impl Run<'_> {
    async fn get(&self, path: &str, key: &str) -> Api<Value> {
        self.lease
            .broker
            .call(&format!("{}{path}", self.root), key, false, None)
            .await
    }
    async fn post(&self, path: &str, key: &str, data: &Value) -> Api<Value> {
        self.lease
            .broker
            .call(&format!("{}{path}", self.root), key, true, Some(data))
            .await
    }
    async fn admin(&self, path: &str, data: &Value) -> Api<Value> {
        self.post(path, &self.lease.secret, data).await
    }
    async fn enroll(&mut self) -> Api<()> {
        let count = u(&self.lease.config["coordinators"]).clamp(1, 4);
        for i in 1..=count {
            let route = if count == 1 {
                "/coordinator/credentials".to_owned()
            } else {
                format!("/coordinators/node-{i}/credentials")
            };
            let result = self.admin(&route, &json!({})).await?;
            self.coordinates.push(s(&result["coordinatorToken"]).into())
        }
        Ok(())
    }
    async fn assign(&self) -> Api<bool> {
        // The coordinator sees only eligible candidates. Planning is repeated
        // after each accepted assignment to respect reservations and capacity.
        let view = self
            .get("/coordinator/observation", &self.coordinates[0])
            .await?;
        if array(&view["tasks"])
            .iter()
            .all(|t| array(&t["candidates"]).is_empty())
        {
            return Ok(false);
        }
        for (index, key) in self.coordinates.iter().enumerate() {
            let choices = planner::plan(&view, index, self.coordinates.len())?;
            if let Some((task, agent)) = choices.first() {
                let data = json!({"requestId":request_id(),"taskId":task,"agentId":agent,"observedTick":view["tick"]});
                let result = self.post("/coordinator/decisions", key, &data).await?;
                if result["decision"]["status"] == "accepted" {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
    async fn act(&mut self, id: &str) -> Api<()> {
        if !token_id(id, 64) {
            return Err(bad("runner_invalid_agent"));
        }
        if !self.credentials.contains_key(id) {
            let result = self
                .admin(&format!("/agents/{id}/credentials"), &json!({}))
                .await?;
            self.credentials
                .insert(id.into(), s(&result["agentToken"]).to_string());
        }
        let key = &self.credentials[id];
        let view = self.get(&format!("/observations/{id}"), key).await?;
        let Some(task) = array(&view["assignedTasks"])
            .iter()
            .find(|t| t["status"] == "active")
        else {
            return Ok(());
        };
        let tick = u(&view["tick"]) + 1;
        let mut action = json!({"requestId":request_id(),"targetTick":tick,"expiresTick":tick+40});
        let mut target = task;
        let jobs;
        if self.equipment
            && matches!(
                s(&task["id"]).trim_end_matches("-aux"),
                "deliver" | "repair" | "verify"
            )
        {
            let route = format!("/agents/{id}/equipment-commands");
            jobs = self.get(&route, key).await?;
            let Some(job) = array(&jobs["assignments"])
                .iter()
                .find(|j| j["taskId"] == task["id"])
            else {
                return Ok(());
            };
            match s(&job["readiness"]) {
                "ready" => {
                    let Some(offer) = array(&jobs["available"]).iter().find(|a| {
                        a["taskId"] == task["id"] && a["assignmentId"] == job["assignmentId"]
                    }) else {
                        return Ok(());
                    };
                    extend(
                        &mut action,
                        json!({"operation":"execute","objectId":offer["objectId"],"assignmentId":offer["assignmentId"],"params":select(offer,&["stage","workOperation"])}),
                    );
                    self.post(&route, key, &action).await?;
                    return Ok(());
                }
                "out_of_reach" => target = job,
                _ => return Ok(()),
            }
        }
        if view["executionMode"] != "primitive" {
            action["type"] = "execute_task".into();
            action["taskId"] = task["id"].clone();
        } else if task["withinReach"] == true {
            action["type"] = "work_task".into();
            action["taskId"] = task["id"].clone();
        } else if view["directionOnly"] == true {
            action["type"] = "move".into();
            action["direction"] = planner::garden_direction(&view, task)?;
        } else {
            let point = target.get("approachPoint").unwrap_or(&target["waypoint"]);
            if array(point).len() != 2 {
                return Ok(());
            }
            extend(
                &mut action,
                json!({"type":"move","target":{"x":point[0],"y":point[1]}}),
            )
        }
        self.post(&format!("/agents/{id}/actions"), key, &action)
            .await?;
        Ok(())
    }
}
