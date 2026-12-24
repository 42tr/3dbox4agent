//! Shared, deliberately narrow Scene ↔ Control contract. The scene service never
//! receives the reference answer, test seeds, verifier, or candidate identity.
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Survey {
    pub id: String,
    pub name: String,
    pub role: String,
    pub duration: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_entity_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<[f64; 2]>,
}

/// An optional, authored wait at the root. The compiled condition is checked
/// by the same Scene and World validators as an ordinary task flow.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InlineWait {
    #[serde(rename = "match")]
    pub mode: String,
    pub conditions: Vec<Value>,
    pub timeout: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Start {
    #[serde(default)]
    pub tick: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<InlineWait>,
}

/// All changes are explicit. Keep geometry, spawn locations, resources and
/// physics from the pinned release, even for devices outside the control set.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Preparation {
    pub scene_id: String,
    pub task_ids: Vec<String>,
    #[serde(default)]
    pub additional_tasks: Vec<Survey>,
    #[serde(default)]
    pub start: Start,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_task: Option<String>,
}

pub fn valid_id(v: &str) -> bool {
    (1..=64).contains(&v.len())
        && !matches!(v, "__proto__" | "prototype" | "constructor")
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn unique_ids(ids: &[String], max: usize) -> bool {
    (1..=max).contains(&ids.len())
        && ids.iter().all(|id| valid_id(id))
        && ids.iter().collect::<BTreeSet<_>>().len() == ids.len()
}

impl Preparation {
    pub fn validate(&self) -> Result<()> {
        ensure!(valid_id(&self.scene_id), "evaluation_scene_invalid");
        ensure!(unique_ids(&self.task_ids, 12), "evaluation_tasks_invalid");
        if let Some(id) = &self.after_task {
            ensure!(
                self.task_ids.len() == 3 && self.task_ids.contains(id),
                "evaluation_trigger_invalid"
            );
        }
        ensure!(
            self.start.tick <= 500
                && self
                    .start
                    .gate_id
                    .as_deref()
                    .is_none_or(|id| valid_id(id) && self.start.tick == 0),
            "evaluation_start_invalid"
        );
        if let Some(wait) = &self.start.when {
            ensure!(
                self.start.tick == 0
                    && self.start.gate_id.is_none()
                    && (1..=500).contains(&wait.timeout)
                    && matches!(wait.mode.as_str(), "all" | "any")
                    && (1..=16).contains(&wait.conditions.len())
                    && wait.conditions.iter().all(|c| matches!(
                        c["kind"].as_str(),
                        Some("tick" | "battery" | "available" | "disabled" | "device" | "near")
                    )),
                "evaluation_start_invalid"
            );
        }
        let mut extra = BTreeSet::new();
        for t in &self.additional_tasks {
            ensure!(
                extra.insert(&t.id)
                    && self.task_ids.contains(&t.id)
                    && valid_id(&t.role)
                    && (1..=120).contains(&t.duration)
                    && !t.name.trim().is_empty()
                    && t.name.chars().count() <= 48
                    && !t.name.chars().any(char::is_control)
                    && (t.target_entity_id.is_some() ^ t.target.is_some())
                    && t.target_entity_id.as_deref().is_none_or(valid_id)
                    && t.target
                        .is_none_or(|p| p.iter().all(|x| (0.0..=256.0).contains(x))),
                "evaluation_survey_invalid"
            );
        }
        Ok(())
    }

    /// Built only from a validated release document. The result is passed back
    /// through the normal scene compiler before World can ever see it.
    pub fn apply(&self, source: &Value) -> Result<(Value, Value)> {
        self.validate()?;
        ensure!(source["id"] == self.scene_id, "evaluation_scene_mismatch");
        let old = source["tasks"]
            .as_array()
            .context("evaluation_tasks_invalid")?;
        let flow = &source["world"]["taskFlow"];
        let nodes = flow["nodes"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut tasks = vec![];
        let mut new_jobs = vec![];
        let mut names = BTreeSet::new();
        let mut removed_dependencies = vec![];
        for id in &self.task_ids {
            let existing = old.iter().find(|t| t["id"] == *id);
            let extra = self.additional_tasks.iter().find(|t| &t.id == id);
            ensure!(
                existing.is_some() ^ extra.is_some(),
                "evaluation_task_reference"
            );
            let mut job = if let Some(task) = existing {
                ensure!(task["behavior"] == "survey", "evaluation_survey_only");
                if task["dependsOn"].as_array().is_some_and(|a| !a.is_empty()) {
                    removed_dependencies.push(json!({"id":id,"depends_on":task["dependsOn"]}));
                }
                task.clone()
            } else {
                let task = extra.context("evaluation_task_reference")?;
                ensure!(
                    !nodes.iter().any(|n| n["id"] == *id),
                    "evaluation_task_reference"
                );
                let mut t = json!({"id":id,"name":task.name,"role":task.role,"behavior":"survey",
                    "capability":"survey","duration":task.duration});
                if let Some(entity) = &task.target_entity_id {
                    t["targetEntityId"] = json!(entity);
                } else {
                    t["target"] = json!(task.target);
                }
                new_jobs.push(json!({"id":id,"name":task.name}));
                t
            };
            let name = job["name"].as_str().unwrap_or("").trim().to_owned();
            ensure!(
                !name.is_empty() && !name.chars().any(char::is_control) && names.insert(name),
                "evaluation_task_names"
            );
            job["dependsOn"] = match &self.after_task {
                Some(first) if id != first => json!([first]),
                _ => json!([]),
            };
            tasks.push(job);
        }
        let mut doc = source.clone();
        doc["tasks"] = json!(tasks);
        doc.as_object_mut().unwrap().remove("taskLayout");
        let world = doc["world"]
            .as_object_mut()
            .context("evaluation_scene_invalid")?;
        world.remove("taskFlow");
        let start = if let Some(id) = &self.start.gate_id {
            let gate = nodes
                .iter()
                .find(|n| n["type"] == "wait" && n["id"] == *id)
                .context("evaluation_start_missing")?;
            ensure!(
                !flow["links"]
                    .as_array()
                    .is_some_and(|edges| edges.iter().any(|e| e["to"] == *id)),
                "evaluation_start_has_input"
            );
            Some(gate.clone())
        } else if let Some(condition) = &self.start.when {
            ensure!(
                !self.task_ids.iter().any(|id| id == "eval-start"),
                "evaluation_start_invalid"
            );
            Some(
                json!({"id":"eval-start","name":"试题开放条件","type":"wait","match":condition.mode,
                "conditions":condition.conditions,"timeout":condition.timeout}),
            )
        } else if self.start.tick > 0 {
            ensure!(
                !self.task_ids.iter().any(|id| id == "eval-start"),
                "evaluation_start_invalid"
            );
            Some(
                json!({"id":"eval-start","name":"开放作业","type":"wait","match":"all",
                "conditions":[{"kind":"tick","op":"gte","value":self.start.tick}],"timeout":self.start.tick+1}),
            )
        } else {
            None
        };
        if let Some(gate) = &start {
            let links = self
                .task_ids
                .iter()
                .filter(|id| self.after_task.as_ref().is_none_or(|first| first == *id))
                .map(|id| json!({"from":gate["id"],"port":"yes","to":id}))
                .collect::<Vec<_>>();
            world.insert(
                "taskFlow".into(),
                json!({"version":1,"nodes":[gate],"links":links}),
            );
        }
        let dropped = old
            .iter()
            .filter(|t| !self.task_ids.iter().any(|id| t["id"] == *id))
            .map(|t| json!({"id":t["id"],"name":t["name"]}))
            .collect::<Vec<_>>();
        let removed = nodes
            .iter()
            .filter(|n| self.start.gate_id.as_ref().is_none_or(|id| n["id"] != *id))
            .cloned()
            .collect::<Vec<_>>();
        let diff = json!({"removed_nodes":removed,"old_links":flow["links"],"removed_tasks":dropped,
          "removed_dependencies":removed_dependencies,"added_tasks":new_jobs,"start":start,
          "new_links":doc["world"]["taskFlow"]["links"],"after_task":self.after_task,"task_ids":self.task_ids});
        Ok((doc, diff))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source() -> Value {
        json!({"id":"sample","entities":[{"id":"a","name":"车"}],"taskLayout":{"x":20},
            "world":{"worldSize":100,"taskFlow":{"version":1,
            "nodes":[{"id":"ready","type":"wait"},{"id":"automatic","type":"branch"}],
            "links":[{"from":"ready","to":"first","port":"yes"},{"from":"first","to":"automatic","port":"out"},
                {"from":"automatic","to":"next","port":"yes"}]}},
            "tasks":[{"id":"next","name":"继续","behavior":"survey","dependsOn":["first"]},
                {"id":"first","name":"起点","behavior":"survey"},
                {"id":"old","name":"旧任务","behavior":"transport"}]})
    }
    fn plan() -> Preparation {
        serde_json::from_value(
            json!({"scene_id":"sample","task_ids":["first","next","finish"],
            "start":{"gate_id":"ready"},"after_task":"first","additional_tasks":[
                {"id":"finish","name":"返回","duration":2,"role":"rover","target":[12,13]}]}),
        )
        .unwrap()
    }
    #[test]
    fn compile_only_changes_the_pinned_copy() {
        let doc = source();
        let (derived, changes) = plan().apply(&doc).unwrap();
        assert_eq!(doc, source());
        assert_eq!(derived["entities"], doc["entities"]);
        assert!(derived.get("taskLayout").is_none());
        assert_eq!(
            derived["world"]["taskFlow"]["nodes"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            derived["world"]["taskFlow"]["links"],
            json!([{"from":"ready","to":"first","port":"yes"}])
        );
        for n in [1, 2] {
            assert_eq!(derived["tasks"][n]["dependsOn"], json!(["first"]));
        }
        assert_eq!(changes["removed_nodes"][0]["id"], "automatic");
        assert_eq!(changes["added_tasks"][0]["id"], "finish");
        assert_eq!(changes["removed_tasks"][0]["id"], "old");
        assert_eq!(changes["removed_dependencies"][0]["id"], "next");
        assert_eq!(plan().apply(&doc).unwrap(), (derived, changes));
    }
    #[test]
    fn gate_and_bindings_are_unambiguous() {
        let mut p = plan();
        p.start.tick = 1;
        assert!(p.validate().is_err());
        p.start = serde_json::from_value(json!({"when":{"match":"all","timeout":12,"conditions":[
            {"kind":"available","op":"gte","value":1},{"kind":"tick","op":"gte","value":7}]}}))
        .unwrap();
        p.after_task = None;
        let (copy, _) = p.apply(&source()).unwrap();
        assert_eq!(
            copy["world"]["taskFlow"]["links"].as_array().unwrap().len(),
            3
        );
        assert_eq!(
            copy["world"]["taskFlow"]["nodes"][0]["conditions"][1]["value"],
            7
        );
        p.additional_tasks[0].target_entity_id = Some("other".into());
        assert!(p.validate().is_err());
        p.additional_tasks.clear();
        assert!(p.apply(&source()).is_err());
        for id in ["", "..", "a/b", "__proto__", "prototype", "constructor"] {
            assert!(!valid_id(id));
        }
        assert!(serde_json::from_value::<Preparation>(
            json!({"scene_id":"sample","task_ids":["first"],"seed":5})
        )
        .is_err());
    }
    #[test]
    fn never_reuse_a_wait_with_an_input_or_a_non_survey_job() {
        let mut doc = source();
        doc["world"]["taskFlow"]["links"][0]["to"] = json!("ready");
        assert_eq!(
            plan().apply(&doc).unwrap_err().to_string(),
            "evaluation_start_has_input"
        );
        let mut p = plan();
        p.task_ids[1] = "old".into();
        assert_eq!(
            p.apply(&source()).unwrap_err().to_string(),
            "evaluation_survey_only"
        );
    }
}
