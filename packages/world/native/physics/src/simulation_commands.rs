//! Command admission for the native host. The HTTP layer supplies identities
//! separately so that request fields cannot select another credential.
use super::*;
fn no(reason: &str) -> Value {
    json!({"ok":false,"reason":reason})
}
fn id(v: &Value) -> bool {
    v.as_str().is_some_and(crate::token)
}
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len() && a.iter().all(|(k, v)| b.get(k).is_some_and(|o| same(v, o)))
        }
        _ => a == b,
    }
}

impl Simulation {
    pub fn lidar(
        &mut self,
        w: &Value,
        agent: &str,
        z: f64,
        count: u32,
        range: f64,
    ) -> Result<Vec<Option<f64>>> {
        let temporary;
        let physics = if let Some(p) = self.physics.as_mut() {
            p.update_roadblocks(self.environment.physical_roadblocks()?)?;
            p
        } else {
            temporary = PhysicsWorld::new(
                pick(
                    w,
                    &[
                        "worldSize",
                        "obstacles",
                        "agents",
                        "roadblocks",
                        "heightfield",
                        "surfaceDomain",
                    ],
                )
                .to_string(),
            )?;
            &temporary
        };
        Ok(physics
            .lidar(agent.into(), z, count, range)?
            .into_iter()
            .map(|n| (n >= 0.0).then_some(n))
            .collect())
    }

    /// A failed multi-component command never leaks any intermediate state.
    /// The tick path already performs an atomic commit, without this copy.
    pub fn command(&mut self, op: &str, actor: &str, input: &Value) -> Result<Value> {
        let mut staged = self.clone();
        let result = staged.apply(op, actor, input)?;
        if result["ok"] == true && result["duplicate"] != true && result["changed"] != false {
            staged.control.validate_commit(&staged.ledger)?;
            staged.requests.validate_commit()?;
            *self = staged;
        }
        Ok(result)
    }

    fn apply(&mut self, op: &str, actor: &str, input: &Value) -> Result<Value> {
        let now = self.tick() as f64;
        let result = match op {
            "actions" | "cancel" => return self.action(actor, input, op == "cancel"),
            "equipment-commands" => {
                let result = self.action(actor, &input["action"], false)?;
                if result["ok"] == true && result["duplicate"] != true {
                    self.event(input["event"].clone())?;
                }
                return Ok(result);
            }
            "fault" | "low-energy" => return self.interrupt(op, input),
            "dispatch-mode" => return self.mode(&input["mode"]),
            "assign" => {
                let result = decode(self.tasks.assign_planned_events(
                    pick(input, &["taskId", "agentId"]).to_string(),
                    now,
                    &mut self.motion,
                    &self.environment,
                    &mut self.resources,
                    &mut self.control,
                    &mut self.ledger,
                )?)?;
                if result["ok"] == true {
                    self.refresh()?
                }
                return Ok(result);
            }
            "message" => {
                let mut cmd = pick(input, &["from", "to", "text", "via", "requestId"]);
                if !actor.is_empty() {
                    cmd["from"] = actor.into()
                }
                if input.get("via").is_none() {
                    cmd["via"] = json!([])
                }
                if !cmd["via"].is_array() {
                    return Ok(no("invalid_relay_route"));
                }
                if input.get("requestId").is_some_and(|v| !id(v)) {
                    return Ok(no("invalid_request_id"));
                }
                self.peer.send_events(
                    cmd.to_string(),
                    now,
                    &self.motion,
                    &self.environment,
                    &mut self.control,
                    &mut self.ledger,
                )?
            }
            "communication-outage" => self.peer.interrupt_events(
                input["agentId"].as_str().unwrap_or_default().into(),
                input["duration"].as_f64().unwrap_or_default(),
                now,
                &self.motion,
                &self.environment,
                &mut self.control,
                &mut self.ledger,
            )?,
            "roadblock" | "terrain-effect" => {
                let cmd = if op == "roadblock" {
                    json!({"kind":"roadblock","rect":pick(&input["rect"],&["x","y","w","h"]),"duration":input["duration"]})
                } else {
                    json!({
                        "kind": "terrain",
                        "zoneId": input["zoneId"],
                        "duration": input["duration"],
                        "speedFactor": input.get("speedFactor").unwrap_or(&json!(0.5)),
                        "energyFactor": input.get("energyFactor").unwrap_or(&json!(1.8)),
                    })
                };
                let result = decode(self.environment.inject_events(
                    cmd.to_string(),
                    now,
                    &mut self.motion,
                    &self.tasks,
                    &self.actions,
                    &self.resources,
                    &mut self.control,
                    &mut self.ledger,
                )?)?;
                if op == "roadblock" && result["ok"] == true {
                    self.refresh()?
                }
                return Ok(result);
            }
            "sample-reports" | "evidence" => {
                let (channel, source) = if op == "evidence" {
                    ("evidence", "scanRequestId")
                } else {
                    ("sample", "taskId")
                };
                if !id(&input["requestId"]) || !id(&input[source]) {
                    return Ok(no(if op == "evidence" {
                        "invalid_evidence_request"
                    } else {
                        "invalid_sample_report"
                    }));
                }
                let mut cmd = pick(input, &["requestId", source]);
                cmd["agentId"] = actor.into();
                self.reports.submit_events(
                    channel.into(),
                    cmd.to_string(),
                    now,
                    &self.motion,
                    &self.environment,
                    &self.tasks,
                    &self.actions,
                    &self.resources,
                    &self.peer,
                    &mut self.control,
                    &mut self.ledger,
                )?
            }
            "decisions" | "proposals" | "revocations" => return self.coordinate(op, actor, input),
            _ => return Ok(no("unknown_command")),
        };
        decode(result)
    }

    fn coordinate(&mut self, op: &str, actor: &str, input: &Value) -> Result<Value> {
        let mode = self.control.dispatch_mode()?;
        if !matches!(
            mode,
            "external" | "networked_external" | "networked_reported"
        ) {
            return Ok(no("external_mode_required"));
        }
        let now = self.tick() as f64;
        let mut cmd = pick(input, &["requestId", "observedTick"]);
        if !actor.is_empty() {
            cmd["coordinatorId"] = actor.into()
        }
        let result = match op {
            "decisions" => {
                merge(&mut cmd, pick(input, &["agentId", "taskId"]))?;
                cmd["actor"] = "external".into();
                if mode == "external" {
                    self.dispatch.immediate_events(
                        cmd.to_string(),
                        now,
                        &mut self.motion,
                        &self.environment,
                        &mut self.tasks,
                        &mut self.resources,
                        &self.actions,
                        &self.peer,
                        &self.reports,
                        &mut self.control,
                        &mut self.ledger,
                    )?
                } else {
                    self.dispatch.external_events(
                        cmd.to_string(),
                        now,
                        &self.motion,
                        &self.environment,
                        &self.tasks,
                        &self.resources,
                        &self.actions,
                        &self.peer,
                        &self.reports,
                        &mut self.control,
                        &mut self.ledger,
                    )?
                }
            }
            "revocations" => {
                merge(
                    &mut cmd,
                    pick(
                        input,
                        &["agentId", "taskId", "assignmentId", "requireBlockedSince"],
                    ),
                )?;
                self.requests.revoke(
                    cmd.to_string(),
                    now,
                    &mut self.motion,
                    &self.environment,
                    &mut self.resources,
                    &mut self.tasks,
                    &mut self.actions,
                    &mut self.control,
                    &mut self.ledger,
                )?
            }
            _ => {
                let mut task = pick(&input["task"], SURVEY);
                if task.get("behavior").is_some_and(|v| v != "survey")
                    || task.get("capability").is_some_and(|v| v != "inspect")
                    || arr(&task["target"])
                        .iter()
                        .any(|n| n.as_f64().is_none_or(|n| n > self.environment.world_size()))
                {
                    return Ok(no("invalid_task_proposal"));
                }
                task["behavior"] = "survey".into();
                task["capability"] = "inspect".into();
                cmd["task"] = task;
                merge(
                    &mut cmd,
                    pick(input, &["evidenceId", "sensorEvidenceId", "sampleReportId"]),
                )?;
                self.requests.propose_world(
                    cmd.to_string(),
                    now,
                    &mut self.tasks,
                    &mut self.resources,
                    &mut self.perceptions,
                    &mut self.dispatch,
                    &self.reports,
                    &mut self.control,
                    &mut self.ledger,
                )?
            }
        };
        let result = decode(result)?;
        if result["assigned"] == true
            || result["duplicate"] == false
                && (result["revocation"]["status"] == "accepted"
                    || result["proposal"]["status"] == "accepted")
        {
            self.refresh()?
        }
        Ok(result)
    }

    fn mode(&mut self, mode: &Value) -> Result<Value> {
        if self.done() {
            return Ok(no("world_finished"));
        }
        if !matches!(
            mode.as_str(),
            Some("rule" | "networked" | "external" | "networked_external" | "networked_reported")
        ) {
            return Ok(no("invalid_dispatch_mode"));
        }
        let previous = self.control.dispatch_mode()?;
        if mode == previous {
            return Ok(json!({"ok":true,"changed":false}));
        }
        let now = self.tick() as f64;
        self.dispatch.cancel_events(
            "mode_changed".into(),
            now,
            &self.motion,
            &self.environment,
            &self.tasks,
            &self.resources,
            &self.actions,
            &self.peer,
            &self.reports,
            &mut self.control,
            &mut self.ledger,
        )?;
        if previous == "networked_reported" {
            let count = decode(self.reports.cancel("status".into(), true, now)?)?;
            if count != 0 {
                self.event(json!({"message":"指挥方式切换，未送达的状态报告已取消","type":"warning","kind":"reports_cancelled","count":count}))?
            }
        }
        self.control.set_mode(mode.to_string(), &self.ledger)?;
        self.event(json!({"message":"指挥方式已切换","type":"info","kind":"dispatch_mode_changed","previous":previous,"mode":mode}))?;
        if mode == "networked_reported" {
            self.reports.schedule_events(
                now,
                &self.motion,
                &self.environment,
                &self.tasks,
                &self.actions,
                &self.resources,
                &self.peer,
                &mut self.control,
                &mut self.ledger,
            )?;
        }
        Ok(json!({"ok":true,"changed":true}))
    }

    fn event(&mut self, event: Value) -> Result<()> {
        self.control.task_event(&mut self.ledger, event)
    }

    fn interrupt(&mut self, op: &str, input: &Value) -> Result<Value> {
        let cmd = if op == "low-energy" {
            json!({"kind":"low_energy","agentId":input["agentId"],"level":input["level"]})
        } else if input.as_object().is_some_and(|v| v.is_empty()) {
            json!({"kind":"fault"})
        } else {
            if !id(&input["agentId"])
                || input.as_object().is_none_or(|v| {
                    v.keys()
                        .any(|k| k != "agentId" && k != "expectedFaultGeneration")
                })
            {
                return Ok(no("invalid_fault"));
            }
            let mut c = input.clone();
            c["kind"] = "device_fault".into();
            c
        };
        let result = decode(self.tasks.interrupt(
            cmd.to_string(),
            self.tick() as f64,
            &mut self.motion,
            &self.environment,
            &mut self.resources,
            &mut self.actions,
            &self.control,
            &self.ledger,
        )?)?;
        if result["ok"] != true {
            return Ok(if result["reason"].is_null() {
                no("no_active_task")
            } else {
                result
            });
        }
        for effect in arr(&result["effects"]) {
            let mut event = effect.clone();
            let id = if effect["kind"] == "action_status" {
                decode(
                    self.actions
                        .action(effect["index"].as_f64().ok_or_else(invalid)?)?,
                )?["agentId"]
                    .as_str()
                    .ok_or_else(invalid)?
                    .to_owned()
            } else {
                effect["agentId"].as_str().ok_or_else(invalid)?.into()
            };
            let name = self.motion.activation_components(&id)?.2.name;
            event["type"] = "warning".into();
            match effect["kind"].as_str().ok_or_else(invalid)? {
                "action_status" => {
                    event = self.actions.interruption_event(
                        effect["index"].as_u64().ok_or_else(invalid)? as usize,
                        &name,
                    )?
                }
                "wait_cancelled" => {
                    event = WorldActions::lifecycle_wait_fact(&name, &id, &effect["wait"])?
                }
                "part_dropped" => event["message"] = "运输中断，备件留在当前位置".into(),
                "device_fault" => {
                    event["message"] = format!(
                        "{} {}",
                        name,
                        if effect.get("taskId").is_some() {
                            "设备退出，任务等待重新分配"
                        } else {
                            "设备故障，等待现场恢复"
                        }
                    )
                    .into()
                }
                "low_energy_injected" => {
                    event["message"] = format!(
                        "{} 电量降至 {}，退出当前工作",
                        name,
                        effect["level"].as_f64().ok_or_else(invalid)?
                    )
                    .into()
                }
                "low_energy_replan" => {
                    event["message"] = format!("{} 电量不足，任务等待重新分配", name).into()
                }
                _ => return Err(invalid()),
            }
            self.event(event)?;
        }
        self.refresh()?;
        Ok(json!({"ok":true}))
    }

    fn action(&mut self, agent: &str, input: &Value, cancel: bool) -> Result<Value> {
        let Ok((_, position, actor, _)) = self.motion.activation_components(agent) else {
            return Ok(no("unknown_agent"));
        };
        let Some(request) = input["requestId"].as_str().filter(|v| crate::token(v)) else {
            return Ok(no(if cancel {
                "invalid_request_id"
            } else {
                "invalid_action"
            }));
        };
        let prior = self.actions.lookup(agent, request);
        let tick = self.tick();
        if cancel {
            let Some(index) = prior else {
                return Ok(no("action_not_found"));
            };
            let mut result = decode(self.actions.cancel_intent_events(
                index as f64,
                tick as f64,
                &mut self.motion,
                &self.environment,
                &mut self.resources,
                &mut self.tasks,
                &mut self.control,
                &mut self.ledger,
            )?)?;
            if result["ok"] == true {
                result["action"] = decode(self.actions.action(index as f64)?)?;
                if result["duplicate"] != true {
                    self.refresh()?
                }
            }
            return Ok(result);
        }
        let label = match input["type"].as_str() {
            Some("scan") => "扫描",
            Some("charge") => "补能",
            Some("move") => "移动",
            Some("execute_task") => "执行任务",
            Some("work_task") => "执行作业",
            Some("rescue") => "现场救援",
            _ => return Ok(no("invalid_action")),
        };
        let (Some(target), Some(expires)) =
            (input["targetTick"].as_u64(), input["expiresTick"].as_u64())
        else {
            return Ok(no("invalid_action"));
        };
        if self.control.direction_only() {
            let forbidden = match input["type"].as_str() {
                Some("execute_task") => true,
                Some("move") => !input["direction"].is_object() || input.get("target").is_some(),
                Some("charge") => {
                    let [x, y] = self.environment.activation_station()?;
                    (position.x - x).hypot(position.y - y) > 1e-5
                }
                _ => false,
            };
            if forbidden {
                return Ok(no("maze_direction_required"));
            }
        }
        if let Some(op) = input.get("operation") {
            if input["type"] != "work_task"
                || crate::world_tasks::operation::Operation::parse(op).is_none()
            {
                return Ok(no("invalid_action"));
            }
            if !self.control.primitive_mode() {
                return Ok(no("task_operations_unavailable"));
            }
        }
        if input.get("faultSeq").is_some()
            || input["type"] != "rescue"
                && ["targetAgentId", "observedTick", "faultGeneration"]
                    .iter()
                    .any(|&k| input.get(k).is_some())
        {
            return Ok(no("invalid_action"));
        }
        let mut action = pick(
            input,
            &[
                "requestId",
                "type",
                "operation",
                "targetTick",
                "expiresTick",
                "target",
                "targetAgentId",
                "observedTick",
                "faultGeneration",
            ],
        );
        if matches!(input["type"].as_str(), Some("execute_task" | "work_task")) {
            if !id(&input["taskId"]) {
                return Ok(no("invalid_action"));
            }
            action["taskId"] = input["taskId"].clone()
        }
        if let Some(reason) = crate::world_actions::primitive::prepare(
            input,
            &mut action,
            &position,
            &actor,
            &self.environment,
            self.physics.is_none() || self.control.direction_only(),
        )? {
            return Ok(no(reason));
        }
        if let Some(index) = prior {
            let old = decode(self.actions.action(index as f64)?)?;
            let intent = |value: &Value| {
                let mut key = pick(
                    value,
                    &[
                        "requestId",
                        "type",
                        "targetTick",
                        "expiresTick",
                        "taskId",
                        "targetAgentId",
                        "observedTick",
                        "faultGeneration",
                        "survey",
                        "operation",
                    ],
                );
                if value["direction"].is_object() {
                    key["direction"] = pick(&value["direction"], &["bearingDeg", "distanceM"])
                } else if let Some(delta) = value["flight"].get("deltaM") {
                    key["vertical"] = delta.clone()
                } else if let Some(control) = value["flight"].get("control") {
                    key["flightControl"] = control.clone()
                } else if let Some(target) = value.get("target") {
                    key["target"] = target.clone()
                }
                key
            };
            if !same(&intent(&action), &intent(&old)) {
                return Ok(no("request_id_conflict"));
            }
            return Ok(json!({"ok":true,"duplicate":true,"action":old}));
        }
        if self.done() {
            return Ok(no("world_finished"));
        }
        if target <= tick as u64 || expires < target || expires > tick as u64 + 100 {
            return Ok(no("invalid_schedule"));
        }
        if self.actions.len() >= 1000 {
            return Ok(no("action_limit"));
        }
        if input["type"] == "work_task" {
            let events = self.ledger.entries()?;
            if self.actions.maintenance_pending(
                agent,
                input["taskId"].as_str().ok_or_else(invalid)?,
                events,
            ) {
                return Ok(no("task_execution_busy"));
            }
            if input.get("operation").is_some() {
                let (_, _, assignment) = self
                    .tasks
                    .activation_context(input["taskId"].as_str(), agent)?;
                let Some(task) = assignment.filter(|t| input["taskId"] == t.id) else {
                    return Ok(no("task_not_assigned"));
                };
                action["operationAssignmentId"] = json!(task.assignment_id);
            }
        }
        if input["type"] == "rescue" {
            let obs = self.agent_observation(agent)?;
            if !arr(&obs["memory"]).iter().any(|a| {
                a["kind"] == "agent"
                    && a["id"] == input["targetAgentId"]
                    && a["status"] == "fault"
                    && a["faultGeneration"] == input["faultGeneration"]
                    && a["observedTick"] == input["observedTick"]
            }) {
                return Ok(no("fault_not_observed"));
            }
            let Some(fault) = self.ledger.entries()?.iter().rev().find(|e| {
                e["kind"] == "device_fault"
                    && e["agentId"] == input["targetAgentId"]
                    && e["tick"].as_u64() <= input["observedTick"].as_u64()
            }) else {
                return Ok(no("fault_not_observed"));
            };
            action["faultSeq"] = fault["seq"].clone();
        }
        action["agentId"] = agent.into();
        action["submittedTick"] = tick.into();
        action["status"] = "pending".into();
        if self
            .actions
            .submit(action.to_string(), tick as f64)
            .is_err()
        {
            return Ok(no("invalid_action"));
        }
        self.event(json!({"message":format!("{} 提交{}意图",actor.name,label),"type":"info","kind":"action_submitted","agentId":agent,"requestId":request,"actionType":input["type"]}))?;
        Ok(json!({"ok":true,"action":action,"duplicate":false}))
    }
}

impl Simulation {
    /// Assemble a consistent replacement privately. The caller can preview
    /// this value, or append its snapshot to the journal before swapping it in.
    pub fn stage_geometry(
        &self,
        world: &Value,
        obstacles: &[Value],
        edits: Value,
        mut event: Value,
    ) -> Result<(Option<Self>, Value)> {
        let mut staged = self.clone();
        staged
            .environment
            .replace_obstacles(serde_json::to_string(obstacles).map_err(|_| invalid())?)?;
        let blocks: Vec<_> = obstacles.iter().map(|v| pick(v, BLOCK)).collect();
        let input = serde_json::to_string(&blocks).map_err(|_| invalid())?;
        if let Some(physics) = &mut staged.physics {
            physics.replace_obstacles(input.clone())?
        }
        staged.perceptions.replace_obstacles(input)?;
        let mut replanned = 0;
        let point = |v: &Value| -> Result<[f64; 2]> {
            Ok([
                v[0].as_f64().ok_or_else(invalid)?,
                v[1].as_f64().ok_or_else(invalid)?,
            ])
        };
        for (index, a) in arr(&world["agents"]).iter().enumerate() {
            if a["disabled"] == true || air(a) {
                continue;
            }
            let id = a["id"].as_str().ok_or_else(invalid)?;
            let start = [
                a["x"].as_f64().ok_or_else(invalid)?,
                a["y"].as_f64().ok_or_else(invalid)?,
            ];
            // Directional movement rechecks the straight segment on each tick.
            if let Some(end) = arr(&a["route"])
                .last()
                .filter(|_| !staged.control.direction_only())
            {
                let Some(route) = staged
                    .environment
                    .task_route(id, start, point(end)?, false)?
                else {
                    return Ok((
                        None,
                        json!({"error":"geometry_route_unreachable","agentId":id}),
                    ));
                };
                if serde_json::from_value::<Vec<[f64; 2]>>(a["route"].clone())
                    .map_err(|_| invalid())?
                    != route
                {
                    staged.motion.update_execution(
                        index as f64,
                        json!({"route":route,"blockedTicks":0,"progressWaypoint":""}).to_string(),
                    )?;
                    replanned += 1
                }
            } else if a["status"] == "working" {
                if let Some(t) = arr(&world["tasks"])
                    .iter()
                    .find(|t| t["status"] == "active" && t["assignee"] == id)
                {
                    let goal = if t["behavior"] == "deliver"
                        && matches!(t["phase"].as_str(), Some("to_pickup" | "loading"))
                    {
                        point(&world["part"]["position"])?
                    } else {
                        point(&t["target"])?
                    };
                    if self.environment.activation_reachable(start, goal, false)?
                        && !staged
                            .environment
                            .activation_reachable(start, goal, false)?
                    {
                        return Ok((None, json!({"error":"geometry_blocks_work","agentId":id})));
                    }
                }
            }
        }
        event["replanned"] = replanned.into();
        staged.extra["geometryEdits"] = edits;
        staged.event(event)?;
        staged.refresh()?;
        staged.control.validate_commit(&staged.ledger)?;
        staged.requests.validate_commit()?;
        Ok((Some(staged), json!({"replanned":replanned})))
    }
}
