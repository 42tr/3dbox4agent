use super::{
    conflict, find_run, hex_digest, storage_error, ApiError, Broker, Result, Run, Storage,
};
use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::PathBuf};
use uuid::Uuid;

fn invalid_archive() -> ApiError {
    ApiError(
        StatusCode::INTERNAL_SERVER_ERROR,
        "runner_comparison_invalid",
    )
}

// Deserialize the World projections only. Frames and sensor data can be large.
#[derive(Deserialize)]
struct Archive {
    #[serde(rename = "recordingContext")]
    context: Recording,
    coverage: Coverage,
    maintenance_contention: Contention,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Recording {
    session_id: Uuid,
    forked_from: Option<Parent>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Parent {
    session_id: Uuid,
    revision: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Coverage {
    revision_range: [u64; 2],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contention {
    stock_exhausted: bool,
    orders: Vec<Order>,
    replenishment: Option<Replenishment>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Replenishment {
    tick: u64,
    order_id: String,
    batch_id: String,
    quantity: u64,
    stockout_seq: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Order {
    id: String,
    equipment_id: String,
    part_id: String,
    batch_id: String,
    status: String,
    consumed_quantity: u64,
    evidence: Vec<Value>,
    #[serde(default)]
    commands: Vec<Value>,
}

impl Order {
    fn summary(&self) -> Value {
        let verification = self
            .evidence
            .iter()
            .rev()
            .find(|e| e["stage"] == "verified")
            .map(|e| {
                let mut mark = json!({"tick": e["tick"], "agentName": e["agentName"]});
                if let Some(seq) = e["seq"].as_u64() {
                    mark["seq"] = json!(seq);
                }
                mark
            });
        json!({"status": self.status, "consumedQuantity": self.consumed_quantity,
            "evidenceCount": self.evidence.len(), "commandCount": self.commands.len(),
            "verification": verification})
    }
}

struct ReportFile {
    path: PathBuf,
    digest: String,
}

impl ReportFile {
    fn for_run(store: &Storage, run: &Run) -> Result<Self> {
        if !run.archived {
            return Err(conflict("runner_replay_unavailable"));
        }
        Ok(Self {
            path: store.report(run.id),
            digest: run.report_id.clone().ok_or_else(invalid_archive)?,
        })
    }

    fn read(self) -> Result<Archive> {
        let bytes = fs::read(self.path).map_err(storage_error)?;
        if hex_digest(&bytes) != self.digest {
            return Err(invalid_archive());
        }
        serde_json::from_slice(&bytes).map_err(|_| invalid_archive())
    }
}

fn compare(source: Archive, branch: Archive, source_id: Uuid, branch_id: Uuid) -> Result<Value> {
    let parent = branch.context.forked_from.ok_or_else(invalid_archive)?;
    let before = source.maintenance_contention;
    let after = branch.maintenance_contention;
    let restock = after.replenishment.ok_or_else(invalid_archive)?;
    if parent.session_id != source.context.session_id
        || parent.revision != source.coverage.revision_range[1]
        || !before.stock_exhausted
        || !before
            .orders
            .iter()
            .any(|o| o.id == restock.order_id && o.status == "awaiting_stock")
    {
        return Err(invalid_archive());
    }
    let mut remaining = after.orders;
    let mut rows = Vec::with_capacity(before.orders.len());
    for old in before.orders {
        let index = remaining
            .iter()
            .position(|o| o.id == old.id)
            .ok_or_else(invalid_archive)?;
        let new = remaining.swap_remove(index);
        if old.equipment_id != new.equipment_id
            || old.part_id != new.part_id
            || (new.id == restock.order_id && new.batch_id != restock.batch_id)
        {
            return Err(invalid_archive());
        }
        rows.push(json!({"id": old.id, "equipmentId": old.equipment_id, "partId": old.part_id,
            "before": old.summary(), "after": new.summary(),
            "evidenceMatches": old.evidence == new.evidence, "commandsMatch": old.commands == new.commands}));
    }
    if !remaining.is_empty() {
        return Err(invalid_archive());
    }
    Ok(
        json!({"sourceRunId": source_id, "runId": branch_id, "replenishment": restock, "orders": rows}),
    )
}

pub(super) async fn get(
    State(broker): State<Broker>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> Result<impl IntoResponse> {
    broker.operator(&headers)?;
    let (source_id, source, branch) = {
        let store = broker.store.lock().await;
        let branch = find_run(&store.db, id)?;
        let source_id = branch
            .restock_from
            .ok_or_else(|| conflict("runner_not_restock_branch"))?;
        let source = find_run(&store.db, source_id)?;
        (
            source_id,
            ReportFile::for_run(&store, source)?,
            ReportFile::for_run(&store, branch)?,
        )
    };
    let summary =
        tokio::task::spawn_blocking(move || compare(source.read()?, branch.read()?, source_id, id))
            .await
            .map_err(|e| storage_error(std::io::Error::other(e)))??;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(summary)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairs_orders_by_id_and_checks_evidence_contents_and_origin() {
        let source_id = Uuid::new_v4();
        let branch_id = Uuid::new_v4();
        let order = |id, status| {
            json!({"id": id, "equipmentId": id, "partId":"kit", "batchId":"first",
            "status": status, "consumedQuantity": 0, "evidence": []})
        };
        let mut accepted = order("aux", "accepted");
        accepted["consumedQuantity"] = json!(1);
        accepted["evidence"] = json!([{"stage":"verified","tick":9,"agentName":"A","seq":12}]);
        accepted["commands"] = json!([{"requestId":"original"}]);
        let waiting = order("main", "awaiting_stock");
        let source = json!({"recordingContext":{"sessionId":source_id}, "coverage":{"revisionRange":[0,10]},
            "maintenance_contention":{"stockExhausted":true, "orders":[waiting, accepted]}});
        let mut supplied = waiting;
        supplied["status"] = json!("in_progress");
        supplied["batchId"] = json!("second");
        // Counts, verification tick and device still agree after these substitutions.
        accepted["evidence"][0]["requestId"] = json!("replacement");
        accepted["commands"][0]["requestId"] = json!("replacement");
        let mut branch = json!({"recordingContext":{"sessionId":branch_id,"forkedFrom":{"sessionId":source_id,"revision":10}},
            "coverage":{"revisionRange":[0,0]}, "maintenance_contention":{"stockExhausted":false,
            "replenishment":{"tick":9,"orderId":"main","batchId":"second","quantity":1,"stockoutSeq":13},
            "orders":[accepted,supplied]}});
        let compare_fixture = |branch: &Value| {
            compare(
                serde_json::from_value(source.clone()).unwrap(),
                serde_json::from_value(branch.clone()).unwrap(),
                source_id,
                branch_id,
            )
        };
        let result = compare_fixture(&branch).unwrap();
        let rows = result["orders"].as_array().unwrap();
        assert_eq!(rows[0]["after"]["status"], "in_progress");
        assert_eq!(rows[1]["before"], rows[1]["after"]);
        assert_eq!(rows[1]["evidenceMatches"], false);
        assert_eq!(rows[1]["commandsMatch"], false);
        branch["recordingContext"]["forkedFrom"]["revision"] = json!(9);
        assert_eq!(
            compare_fixture(&branch).unwrap_err().1,
            "runner_comparison_invalid"
        );
    }
}
