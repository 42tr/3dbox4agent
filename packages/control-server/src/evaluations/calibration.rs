//! Disposable World sessions use the same projection, receipts and proof
//! evaluator as a scored trial. There are no model keys or external callbacks.
use super::*;

pub(super) fn strategies(d: &Draft) -> Vec<&'static str> {
    if d.decision.is_some() {
        return vec!["read", "first", "always_true", "always_false"];
    }
    let mut policies = vec!["plan", "serial"];
    if let Some(g) = &d.goals {
        if g.last_task.is_some() {
            policies.push("early");
        }
        if !g.overlap_pair.is_empty() {
            policies.push("immediate");
        }
    }
    policies
}

fn travel(job: &Value, a: &Value) -> u64 {
    let n = |v: &Value| v.as_f64().unwrap_or_default();
    ((n(&job["target"][0]) - n(&a["x"])).hypot(n(&job["target"][1]) - n(&a["y"]))
        / n(&a["speed"]).max(0.001))
    .ceil() as u64
}

#[derive(Default)]
struct Baseline {
    schedule: Vec<(String, String, u64)>,
}

impl Baseline {
    fn select(
        &mut self,
        d: &Draft,
        p: &Progress,
        policy: &str,
    ) -> Result<Option<(String, String)>> {
        let tasks = rows(&p.view["tasks"]);
        let Some(first) = tasks.first() else {
            return Ok(None);
        };
        let find = |id: &str| tasks.iter().find(|t| t["id"] == id);
        let pair = |t: &Value, a: &Value| -> Result<(String, String)> {
            Ok((field(t, "id")?.to_owned(), field(a, "id")?.to_owned()))
        };
        let assign = |t: &Value| -> Result<Option<(String, String)>> {
            let a = rows(&t["candidates"])
                .iter()
                .min_by_key(|a| travel(t, a))
                .context("evaluation_device_missing")?;
            Ok(Some(pair(t, a)?))
        };
        if let Some(rule) = &d.decision {
            if tasks.len() == 1 || policy == "first" {
                return assign(first);
            }
            let id = match policy {
                "always_true" => &rule.if_true,
                "always_false" => &rule.if_false,
                _ => rule.target(
                    p.view["decision"]["sample"]["battery_milli_percent"]
                        .as_u64()
                        .context("evaluation_reading_missing")? as u32,
                ),
            };
            return assign(find(id).context("evaluation_not_two_choices")?);
        }
        let g = d.goals.as_ref().context("evaluation_mode_invalid")?;
        let busy = !rows(&p.view["active"]).is_empty();
        if policy == "serial" && busy {
            return Ok(None);
        }
        if policy == "early" {
            if let Some(t) = g.last_task.as_deref().and_then(find) {
                return assign(t);
            }
        }
        let complete = |id: &str| {
            p.claims
                .iter()
                .any(|c| c.task_id == id && c.completed_seq.is_some())
        };
        if !g.overlap_pair.is_empty()
            && !g.overlap_pair.iter().all(|id| complete(id))
            && policy == "plan"
        {
            if self.schedule.is_empty() {
                let (Some(a), Some(b)) = (find(&g.overlap_pair[0]), find(&g.overlap_pair[1]))
                else {
                    return Ok(None);
                };
                let mut options = vec![];
                for x in rows(&a["candidates"]) {
                    for y in rows(&b["candidates"]) {
                        if x["id"] != y["id"] {
                            let (ta, tb) = (travel(a, x), travel(b, y));
                            options.push((ta.max(tb), ta + tb, ta, tb, x, y));
                        }
                    }
                }
                let (span, _, ta, tb, x, y) = options
                    .into_iter()
                    .min_by_key(|o| (o.0, o.1))
                    .context("evaluation_overlap_impossible")?;
                for (job, device, time) in [(a, x, ta), (b, y, tb)] {
                    let (task, agent) = pair(job, device)?;
                    self.schedule.push((task, agent, p.tick + span - time));
                }
            }
            return Ok(self
                .schedule
                .iter()
                .find(|(task, agent, when)| p.tick >= *when && p.offered(task, agent))
                .map(|(task, agent, _)| (task.clone(), agent.clone())));
        }
        let count = p
            .claims
            .iter()
            .filter(|c| c.completed_seq.is_some())
            .count();
        if g.last_task.is_some()
            && count + 1 >= g.min_completed
            && g.overlap_pair.iter().all(|id| complete(id))
        {
            if let Some(t) = g.last_task.as_deref().and_then(find) {
                return assign(t);
            }
        }
        let reserve_close = g
            .last_task
            .as_ref()
            .is_some_and(|id| !p.claims.iter().any(|c| &c.task_id == id));
        let assigned = |id: &str| p.claims.iter().any(|c| c.task_id == id);
        if p.claims.len() + usize::from(reserve_close) >= g.min_completed
            && g.overlap_pair.iter().all(|id| assigned(id))
        {
            return Ok(None);
        }
        let allowed = |t: &&Value| {
            g.last_task.as_ref().is_none_or(|id| t["id"] != *id)
                && (policy != "plan"
                    || g.exclusion.as_ref().is_none_or(|z| {
                        !z.contains(
                            t["target"][0].as_f64().unwrap_or_default(),
                            t["target"][1].as_f64().unwrap_or_default(),
                        )
                    }))
        };
        let next = tasks
            .iter()
            .filter(allowed)
            .find(|t| g.overlap_pair.iter().any(|id| t["id"] == *id))
            .or_else(|| tasks.iter().find(allowed));
        if let Some(t) = next {
            return assign(t);
        }
        Ok(None)
    }
}

struct Trial<'a> {
    s: &'a RunService,
    session: &'a Value,
    coordinator: String,
    snapshot: Value,
    progress: Progress,
    reverse: bool,
    tokens: BTreeMap<String, String>,
}

impl Trial<'_> {
    async fn update(&mut self, draft: &Draft, receipt: Option<Receipt<'_>>) -> Result<()> {
        if receipt.is_some() {
            self.snapshot = self.s.snapshot(self.session).await?;
        }
        let w = &self.snapshot["world"];
        let raw = if w["done"] == true || w["failed"] == true {
            json!({})
        } else {
            self.s
                .session_request(
                    self.session,
                    "GET",
                    "/coordinator/observation",
                    &self.coordinator,
                    None,
                )
                .await?
        };
        self.progress
            .update(draft, self.reverse, &self.snapshot, &raw, receipt, u64::MAX)
    }

    async fn assign(&mut self, d: &Draft, task: &str, agent: &str) -> Result<()> {
        let request = Uuid::new_v4().to_string();
        let tick = self.progress.tick;
        let at = now_ms();
        let result=self.s.session_request(self.session,"POST","/coordinator/decisions",&self.coordinator,Some(json!({
            "requestId":request,"observedTick":tick,"expectedRevision":self.progress.revision,"agentId":agent,"taskId":task
        }))).await?;
        ensure!(
            result["decision"]["status"] == "accepted",
            "evaluation_assignment_mismatch"
        );
        self.update(
            d,
            Some(Receipt::Assign {
                task,
                agent,
                request: &request,
                submitted_ms: at,
            }),
        )
        .await?;
        if !self.tokens.contains_key(agent) {
            let token = self
                .s
                .session_request(
                    self.session,
                    "POST",
                    &format!("/agents/{agent}/credentials"),
                    field(&self.session["session"], "admin_token")?,
                    Some(json!({})),
                )
                .await?;
            self.tokens
                .insert(agent.into(), field(&token, "agentToken")?.to_owned());
        }
        let action = Uuid::new_v4().to_string();
        let result=self.s.session_request(self.session,"POST",&format!("/agents/{agent}/actions"),&self.tokens[agent],Some(json!({
            "type":"execute_task","taskId":task,"targetTick":tick+1,"expiresTick":tick+100,"requestId":action
        }))).await?;
        ensure!(
            result["action"]["status"] == "pending",
            "evaluation_action_mismatch"
        );
        self.update(
            d,
            Some(Receipt::Action {
                task,
                agent,
                request: &action,
            }),
        )
        .await
    }

    async fn play(&mut self, d: &Draft, policy: &str) -> Result<Value> {
        let mut driver = Baseline::default();
        self.update(d, None).await?;
        loop {
            let w = &self.snapshot["world"];
            if self.progress.finished(d)
                || w["failed"] == true
                || w["done"] == true
                || self.progress.tick >= d.budget.max_ticks as u64
            {
                break;
            }
            if let Some((task, agent)) = driver.select(d, &self.progress, policy)? {
                self.assign(d, &task, &agent).await?;
            } else {
                let old = self.progress.tick;
                self.snapshot=self.s.session_request(self.session,"POST","/step",field(&self.session["session"],"admin_token")?,
                    Some(json!({"count":1,"expectedRevision":self.progress.revision,"requestId":Uuid::new_v4()}))).await?;
                self.update(d, None).await?;
                ensure!(self.progress.tick > old, "evaluation_frame_gap");
            }
        }
        let p = &self.progress;
        let (status, reason) = if self.snapshot["world"]["failed"] == true {
            ("failed", "world_failed")
        } else if p.finished(d) {
            ("completed", "jobs_completed")
        } else if self.snapshot["world"]["done"] == true {
            ("failed", "evaluation_unreachable")
        } else {
            ("timeout", "tick_budget_exhausted")
        };
        let result = verification::assessment(d, p, status, reason);
        Ok(
            json!({"policy":policy,"tick":p.tick,"verdict":result["verdict"],"reason":result["reason"],
            "finished":status=="completed","choice":p.choice.as_ref().map(|c|
                json!({"tick":c.tick,"battery_milli_percent":c.battery_milli_percent,"selected":c.selected,
                    "options":c.observation["decision"]["options"],"observation":c.observation})),
            "first_offer":p.first_offer,"overlap_ticks":p.overlap_ticks,"first_zone_hit":p.first_zone_hit,"conditions":result["conditions"]}),
        )
    }
}

async fn trial(
    s: &RunService,
    d: &Draft,
    world: &Value,
    case: &Value,
    policy: &str,
) -> Result<(Value, String)> {
    let v = s
        .world(
            "POST",
            "/sessions",
            None,
            Some(json!({"scene":world,"seed":case["seed"],
        "physicsMode":"kinematic","dispatchMode":"external","executionMode":"agent"})),
        )
        .await?;
    let r = json!({"session":{"id":v["sessionId"],"admin_token":v["adminToken"]},"recording_context":v["recordingContext"]});
    let admin = field(&r["session"], "admin_token")?;
    let result = tokio::time::timeout(Duration::from_secs(60), async {
        let digest = leaderboard::runtime_digest(&r).context("evaluation_runtime_unavailable")?;
        let credentials = s
            .session_request(
                &r,
                "POST",
                "/coordinator/credentials",
                admin,
                Some(json!({})),
            )
            .await?;
        let mut engine = Trial {
            s,
            session: &r,
            coordinator: field(&credentials, "coordinatorToken")?.to_owned(),
            snapshot: v,
            progress: Progress::default(),
            reverse: case["reverse"] == true,
            tokens: BTreeMap::new(),
        };
        let mut row = engine.play(d, policy).await?;
        row["case_id"] = case["case_id"].clone();
        row["seed"] = case["seed"].clone();
        row["reverse"] = case["reverse"].clone();
        Ok((row, digest))
    })
    .await;
    s.session_request(&r, "DELETE", "", admin, None).await?;
    result.context("evaluation_calibration_timeout")?
}

pub(super) async fn run(s: &RunService, job: &mut Value, compiled: &Value) -> Result<()> {
    let d = Draft::parse(&compiled["draft"])?;
    let mut expected = std::collections::BTreeSet::new();
    let started = std::time::Instant::now();
    let mut problem = None;
    for case in d.cases() {
        for strategy in strategies(&d) {
            ensure!(
                started.elapsed() < Duration::from_secs(300),
                "evaluation_calibration_timeout"
            );
            let (row, runtime) = trial(s, &d, &compiled["world"], &case, strategy).await?;
            if job["runtime_digest"].is_null() {
                job["runtime_digest"] = json!(runtime);
            }
            ensure!(
                job["runtime_digest"] == runtime,
                "evaluation_runtime_mismatch"
            );
            if let Some(rule) = &d.decision {
                if let Some(n) = row["choice"]["battery_milli_percent"].as_u64() {
                    expected.insert(rule.matches(n as u32));
                }
                if row["finished"] != true {
                    problem = Some("evaluation_unreachable");
                }
            }
            if matches!(strategy, "read" | "plan") && row["verdict"] != "pass" {
                problem = Some("evaluation_reference_failed");
            }
            job["results"].as_array_mut().unwrap().push(row);
            job["completed"] = json!(rows(&job["results"]).len());
            publication::save_job(s, job)?;
        }
    }
    if let Some(issue) = problem {
        bail!("{issue}");
    }
    ensure!(
        d.decision.is_none() || expected.len() == 2,
        "evaluation_unbalanced_cases"
    );
    Ok(())
}
