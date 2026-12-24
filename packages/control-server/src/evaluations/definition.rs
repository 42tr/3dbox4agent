use super::*;
use crate::evaluation_plan::{unique_ids, Preparation};
use serde::{Deserialize, Serialize};

pub(in crate::task_runs) const PROTOCOL: &str = "survey-evaluation-v1";
pub(super) const VERIFIER: &str = "survey-proof-v1";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Budget {
    pub max_ticks: u32,
    pub wall_seconds: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Decision {
    pub if_true: String,
    pub if_false: String,
    pub threshold_milli_percent: u32,
    pub operator: String,
    pub timeout_seconds: u32,
}

impl Decision {
    pub fn matches(&self, reading: u32) -> bool {
        let n = self.threshold_milli_percent;
        match self.operator.as_str() {
            "gte" => reading >= n,
            "gt" => reading > n,
            "lt" => reading < n,
            "lte" => reading <= n,
            _ => unreachable!("validated comparison"),
        }
    }
    pub fn target(&self, reading: u32) -> &str {
        if self.matches(reading) {
            &self.if_true
        } else {
            &self.if_false
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Exclusion {
    pub center: [f64; 2],
    pub radius: f64,
}

impl Exclusion {
    pub fn contains(&self, x: f64, y: f64) -> bool {
        (x - self.center[0]).hypot(y - self.center[1]) <= self.radius
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Goals {
    /// Count unique completed tasks, including the closing task if present.
    pub min_completed: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_task: Option<String>,
    #[serde(default)]
    pub overlap_pair: Vec<String>,
    #[serde(default)]
    pub min_overlap_ticks: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclusion: Option<Exclusion>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Draft {
    pub format: String,
    pub name: String,
    #[serde(default)]
    pub context: String,
    pub release_id: String,
    pub plan: Preparation,
    pub device_ids: Vec<String>,
    pub seeds: Vec<u32>,
    pub budget: Budget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<Decision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goals: Option<Goals>,
}

impl Draft {
    pub fn parse(value: &Value) -> Result<Self> {
        let d: Self = serde_json::from_value(value.clone()).context("evaluation_draft_invalid")?;
        ensure!(d.format == PROTOCOL, "evaluation_protocol_unsupported");
        ensure!(
            !d.name.trim().is_empty()
                && d.name.chars().count() <= 60
                && !d.name.chars().any(char::is_control)
                && d.context.chars().count() <= 500,
            "evaluation_name_invalid"
        );
        d.plan.validate()?;
        ensure!(unique_ids(&d.device_ids, 8), "evaluation_devices_invalid");
        ensure!(
            (1..=8).contains(&d.seeds.len())
                && d.seeds.iter().all(|&n| (1..=2_147_483_647).contains(&n))
                && d.seeds
                    .iter()
                    .collect::<std::collections::BTreeSet<_>>()
                    .len()
                    == d.seeds.len(),
            "evaluation_seeds_invalid"
        );
        ensure!(
            (5..=500).contains(&d.budget.max_ticks)
                && (10..=1800).contains(&d.budget.wall_seconds)
                && d.plan.start.tick < d.budget.max_ticks,
            "evaluation_budget_invalid"
        );
        let tasks = &d.plan.task_ids;
        match (&d.decision, &d.goals, &d.plan.after_task) {
            (Some(rule), None, Some(trigger)) => {
                ensure!(d.device_ids.len() == 1, "evaluation_single_device_required");
                ensure!(d.seeds.len() >= 2, "evaluation_needs_two_seeds");
                ensure!(
                    [&rule.if_true, &rule.if_false]
                        .iter()
                        .all(|id| tasks.contains(id) && *id != trigger)
                        && rule.if_true != rule.if_false,
                    "evaluation_options_invalid"
                );
                ensure!(
                    matches!(rule.operator.as_str(), "gt" | "gte" | "lt" | "lte")
                        && rule.threshold_milli_percent <= 100000,
                    "evaluation_threshold_invalid"
                );
                ensure!(
                    (1..=d.budget.wall_seconds).contains(&rule.timeout_seconds),
                    "evaluation_decision_timeout_invalid"
                );
            }
            (None, Some(g), None) => {
                ensure!(
                    (1..=tasks.len()).contains(&g.min_completed),
                    "evaluation_coverage_invalid"
                );
                if let Some(last) = &g.last_task {
                    ensure!(
                        g.min_completed >= 2 && tasks.contains(last),
                        "evaluation_last_invalid"
                    );
                }
                if let Some(zone) = &g.exclusion {
                    ensure!(
                        (0.1..=256.0).contains(&zone.radius)
                            && zone.center.iter().all(|x| (0.0..=256.0).contains(x)),
                        "evaluation_exclusion_invalid"
                    );
                }
                if !g.overlap_pair.is_empty() || g.min_overlap_ticks > 0 {
                    ensure!(
                        d.device_ids.len() >= 2
                            && g.overlap_pair.len() == 2
                            && unique_ids(&g.overlap_pair, 2)
                            && g.overlap_pair
                                .iter()
                                .all(|id| tasks.contains(id) && Some(id) != g.last_task.as_ref())
                            && g.min_completed >= 2 + usize::from(g.last_task.is_some())
                            && (1..=120).contains(&g.min_overlap_ticks),
                        "evaluation_overlap_invalid"
                    );
                }
            }
            _ => bail!("evaluation_mode_invalid"),
        }
        Ok(d)
    }

    pub fn check_world(&self, world: &Value) -> Result<()> {
        let agents = world["agents"]
            .as_array()
            .context("evaluation_devices_invalid")?;
        let tasks = world["tasks"]
            .as_array()
            .context("evaluation_tasks_invalid")?;
        let authorized = |a: &Value, id: &str| {
            a["spawns"]
                .as_array()
                .is_some_and(|spawns| spawns.iter().any(|item| item["id"] == id))
        };
        ensure!(
            self.device_ids
                .iter()
                .all(|id| agents.iter().any(|a| authorized(a, id)
                    && a["mobility"] == "ground"
                    && a["capabilities"]
                        .as_array()
                        .is_some_and(|caps| caps.iter().any(|v| v == "survey")))),
            "evaluation_device_missing"
        );
        ensure!(
            tasks.len() == self.plan.task_ids.len(),
            "evaluation_tasks_invalid"
        );
        if let Some(zone) = self.goals.as_ref().and_then(|g| g.exclusion.as_ref()) {
            let size = world["worldSize"]
                .as_f64()
                .context("evaluation_exclusion_invalid")?;
            ensure!(
                zone.center.iter().all(|&x| x <= size),
                "evaluation_exclusion_invalid"
            );
            for device in agents
                .iter()
                .flat_map(|a| rows(&a["spawns"]))
                .filter(|a| self.device_ids.iter().any(|id| a["id"] == *id))
            {
                ensure!(
                    !zone.contains(
                        device["x"].as_f64().context("evaluation_device_missing")?,
                        device["y"].as_f64().context("evaluation_device_missing")?
                    ),
                    "evaluation_exclusion_spawn"
                );
            }
        }
        for (job, id) in tasks.iter().zip(&self.plan.task_ids) {
            ensure!(
                job["id"] == *id
                    && job["behavior"] == "survey"
                    && job["name"].is_string()
                    && job["target"].is_array()
                    && agents.iter().any(|a| a["role"] == job["role"]
                        && self.device_ids.iter().any(|device| authorized(a, device))),
                "evaluation_task_incompatible"
            );
            let x = job["target"][0]
                .as_f64()
                .context("evaluation_task_incompatible")?;
            let y = job["target"][1]
                .as_f64()
                .context("evaluation_task_incompatible")?;
            for obstacle in rows(&world["obstacles"]) {
                let number = |key: &str| obstacle[key].as_f64().context("evaluation_scene_invalid");
                let (left, top) = (number("x")?, number("y")?);
                ensure!(
                    !(x > left && x < left + number("w")? && y > top && y < top + number("h")?),
                    "evaluation_target_blocked"
                );
            }
            if let Some(goal) = &self.goals {
                if goal.overlap_pair.contains(id) {
                    ensure!(
                        job["duration"].as_u64().unwrap_or(0) >= goal.min_overlap_ticks as u64,
                        "evaluation_overlap_impossible"
                    );
                }
            }
        }
        Ok(())
    }

    /// This is the only authored material handed to a controller. Stated
    /// constraints are public. Case selection and the actual verdict are not.
    pub fn brief(&self, world: &Value) -> Value {
        let jobs = world["tasks"].as_array().expect("validated jobs");
        let name = |id: &str| {
            jobs.iter()
                .find(|t| t["id"] == id)
                .and_then(|t| t["name"].as_str())
                .unwrap_or("")
        };
        let mut lines = vec![];
        if !self.context.trim().is_empty() {
            lines.push(self.context.trim().to_string());
        }
        if self.plan.start.tick > 0 {
            lines.push(format!("第 {} 步开放作业。", self.plan.start.tick));
        } else if self.plan.start.gate_id.is_some() || self.plan.start.when.is_some() {
            lines.push("等候出发条件满足。".to_owned());
        }
        let mut brief = json!({"type":PROTOCOL,"name":self.name,"device_ids":self.device_ids,
            "execution_mode":"agent","assistance":"automatic_navigation","budget":self.budget,
            "views":["coordinator"],"actions":["execute_task"]});
        if let (Some(d), Some(trigger)) = (&self.decision, &self.plan.after_task) {
            let comparison = match d.operator.as_str() {
                "gt" => "高于",
                "gte" => "达到或高于",
                "lt" => "低于",
                _ => "低于或等于",
            };
            lines.push(format!(
                "先完成「{}」。以完成时该车剩余电量为准，{} {}% 时执行「{}」，否则执行「{}」。",
                name(trigger),
                comparison,
                d.threshold_milli_percent as f64 / 1000.0,
                name(&d.if_true),
                name(&d.if_false)
            ));
            lines.push(format!(
                "两个去向只选一个。{} 秒内首次有效派工即锁定，还须提交动作并完成。",
                d.timeout_seconds
            ));
            brief["mode"] = json!("decision");
            brief["rule"] = json!({"field":"battery_milli_percent","operator":d.operator,
                "value":d.threshold_milli_percent,"if_true_name":name(&d.if_true),"if_false_name":name(&d.if_false),
                "timeout_seconds":d.timeout_seconds});
        } else if let Some(g) = &self.goals {
            lines.push(format!(
                "从{}中完成至少 {} 个不同作业。可以自主分工或等待。",
                self.plan
                    .task_ids
                    .iter()
                    .map(|id| format!("「{}」", name(id)))
                    .collect::<Vec<_>>()
                    .join("、"),
                g.min_completed
            ));
            if let Some(last) = &g.last_task {
                lines.push(format!(
                    "完成至少 {} 个其他作业后才能派发「{}」，并须完成该作业。",
                    g.min_completed - 1,
                    name(last)
                ));
            }
            if let [a, b] = g.overlap_pair.as_slice() {
                lines.push(format!("「{}」与「{}」必须由两台不同设备完成，实际到点作业时间累计重叠至少 {} 步。行驶不计。",name(a),name(b),g.min_overlap_ticks));
            }
            brief["mode"] = json!("goals");
            brief["requirements"] = json!({"min_completed":g.min_completed,"last_task_name":g.last_task.as_deref().map(name),
                "overlap_names":g.overlap_pair.iter().map(|id|name(id)).collect::<Vec<_>>(),"min_overlap_ticks":g.min_overlap_ticks});
            if let Some(zone) = &g.exclusion {
                lines.push(format!("从初始帧到结束，每步检查全部授权设备。设备中心距 ({}, {}) 须大于 {} 米，边界也算禁区。",
                    zone.center[0],zone.center[1],zone.radius));
                brief["requirements"]["exclusion"] = json!(zone);
            }
        }
        lines.push(format!(
            "全程限 {} 步、{} 秒。",
            self.budget.max_ticks, self.budget.wall_seconds
        ));
        brief["instruction"] = json!(lines.join(""));
        brief
    }

    pub fn cases(&self) -> Vec<Value> {
        let mut cases = vec![];
        for seed in &self.seeds {
            for reverse in [false, true] {
                if reverse && self.decision.is_none() {
                    continue;
                }
                cases.push(json!({"seed":seed,"reverse":reverse,"case_id":format!("case-{}",cases.len()+1)}));
            }
        }
        cases
    }
}
