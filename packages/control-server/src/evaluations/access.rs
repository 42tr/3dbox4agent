//! Workspace-wide switches. Local drafts and completed raw archives remain
//! accessible during a rollback. Do not strand an in-flight candidate.
use super::*;
use serde::{Deserialize, Serialize};

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::task_runs) struct Access {
    pub publish: bool,
    pub claim: bool,
    pub reports: bool,
}

pub(in crate::task_runs) fn access(s: &RunService) -> Result<Access> {
    match s.store.get_meta("survey-evaluation-access-v1")? {
        None => Ok(Access::default()),
        Some(raw) => Ok(serde_json::from_str(&raw)?),
    }
}

pub(super) async fn inspect(State(s): State<RunService>, h: HeaderMap) -> ApiResult {
    ensure_operator(&s, &h)?;
    Ok(Json(json!(access(&s)?)))
}
fn ensure_operator(s: &RunService, h: &HeaderMap) -> Result<()> {
    ensure!(principal(s, h)?.operator, "forbidden");
    Ok(())
}

pub(super) async fn configure(
    State(s): State<RunService>,
    h: HeaderMap,
    Json(value): Json<Value>,
) -> ApiResult {
    ensure_operator(&s, &h)?;
    let settings: Access = serde_json::from_value(value).context("invalid_evaluation_settings")?;
    s.store
        .set_meta("survey-evaluation-access-v1", &json!(&settings).to_string())?;
    Ok(Json(json!(settings)))
}
