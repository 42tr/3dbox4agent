//! Replay, branching and retention share an append-only journal. A reader
//! pins the files against deletion, but never holds the session during replay.
use super::{
    camera, journal, maintenance,
    session::{Role, Session},
    World,
};
use crate::common::*;
use axum::http::{HeaderMap, Method, Uri};
use box_physics::Simulation;
use serde_json::{json, Value};
use std::{
    sync::Arc,
    time::{Duration, SystemTime},
};
use tokio::sync::OwnedSemaphorePermit;

mod download;

impl World {
    pub(super) fn maintain_archives(&self, retention: Duration) {
        let Some(dir) = self.0.dir.clone() else {
            return;
        };
        let weak = Arc::downgrade(&self.0);
        let gate = self.0.retention.clone();
        tokio::spawn(async move {
            let mut timer = tokio::time::interval(retention.min(Duration::from_secs(3600)));
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                timer.tick().await;
                let exclusive = gate.clone().write_owned().await;
                let Some(shared) = weak.upgrade() else {
                    break;
                };
                let active = World(shared).registry().sessions.keys().cloned().collect();
                let cutoff = SystemTime::now() - retention;
                let directory = dir.clone();
                // One scan at a time, even when the directory takes longer
                // to traverse than the configured retention interval.
                let result = tokio::task::spawn_blocking(move || {
                    let _lease = exclusive;
                    journal::sweep(&directory, cutoff, &active)
                })
                .await;
                if !matches!(result, Ok(Ok(()))) {
                    tracing::warn!(error=?result, "journal cleanup failed");
                }
            }
        });
    }

    async fn journal_checkpoint(&self, id: &str, admin: &str) -> Api<Option<journal::Checkpoint>> {
        let handle = self.registry().sessions.get(id).cloned();
        let Some(handle) = handle else {
            return Ok(None);
        };
        let _entry = handle
            .queue
            .try_acquire()
            .map_err(|_| err(429, "session_busy"))?;
        let session = handle.state.lock().await;
        if session.closed {
            return Ok(None);
        }
        if session.credentials.get(admin) != Some(&Role::Admin) {
            return Err(auth_error());
        }
        Ok(session.journal.as_ref().map(journal::Journal::checkpoint))
    }

    pub(super) async fn journal(
        &self,
        id: &str,
        method: Method,
        uri: &Uri,
        headers: &HeaderMap,
        op: &str,
        input: Value,
    ) -> Api {
        let Some(dir) = self.0.dir.clone() else {
            return Err(err(404, "journal_disabled"));
        };
        let admin = hash(
            bearer(headers)
                .filter(|t| t.len() == 43 && token_id(t, 43))
                .ok_or_else(auth_error)?,
        );
        let mut download = None;
        let (page, branch, include) = if method == Method::POST && op == "fork" {
            let revision = input["revision"]
                .as_u64()
                .filter(|&n| {
                    n <= 9_007_199_254_740_991
                        && input.as_object().is_some_and(|obj| {
                            obj.keys()
                                .all(|k| matches!(k.as_str(), "revision" | "intervention"))
                        })
                })
                .ok_or_else(|| bad("invalid_fork_revision"))?;
            if input
                .get("intervention")
                .is_some_and(|v| v != "restock_maintenance_kit")
            {
                return Err(bad("invalid_fork_intervention"));
            }
            let page = journal::Page {
                after: revision as i64 - 1,
                limit: 1,
                through: Some(revision),
                replay: true,
            };
            (
                page,
                Some((
                    revision,
                    input.get("intervention").is_some(),
                    self.reserve()?,
                )),
                false,
            )
        } else if method == Method::GET && matches!(op, "" | "replay") {
            let q = query(uri);
            let page = journal::Page::parse(&q, op == "replay")?;
            let include = q.get("camera").is_none_or(|v| v != "0");
            if q.get("archive").is_some_and(|v| v == "1") {
                if !page.replay || page.after != -1 || q.contains_key("limit") {
                    return Err(bad("invalid_replay_cursor"));
                }
                let permit = self
                    .0
                    .archive_downloads
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| err(429, "archive_busy"))?;
                download = Some(download::Download::new(
                    q.get("camera").map(String::as_str),
                    page.through
                        .filter(|_| q.get("gardenLogs").is_some_and(|s| s == "1")),
                    permit,
                ));
            }
            (page, None, include)
        } else {
            return Err(missing());
        };
        let id = id.to_owned();
        let world = self.clone();
        let lease = self.0.retention.clone().read_owned().await;
        let end = self.journal_checkpoint(&id, &admin).await?;
        self.0
            .archives
            .run(move || {
                let read = |sink: Option<&mut journal::FrameSink<'_>>| {
                    journal::page(&dir, &id, &admin, page, end.as_ref(), sink)
                };
                let mut saved = match &mut download {
                    Some(writer) => read(Some(&mut |rev, w| writer.frame(rev, w)))?,
                    None => read(None)?,
                };
                drop(lease);
                saved["active"] = end.is_some().into();
                saved["healthy"] = json!(end.map(|j| j.healthy));
                if let Some(download) = download {
                    return download.finish(saved);
                }
                if let Some((revision, restock, slot)) = branch {
                    return world.fork(saved, revision, restock, slot);
                }
                if include {
                    if let Some(frames) = saved.get_mut("frames").and_then(Value::as_array_mut) {
                        for f in frames {
                            f["cameraFrames"] = camera::capture(&f["world"], &Value::Null)
                        }
                    }
                }
                Ok(ok(&saved))
            })
            .await
    }

    fn fork(
        &self,
        mut saved: Value,
        revision: u64,
        restock: bool,
        slot: OwnedSemaphorePermit,
    ) -> Api {
        if saved["frames"][0]["revision"] != revision {
            return Err(conflict("snapshot_not_available"));
        }
        let source = &saved["metadata"]["runtime"];
        if ["arch", "platform", "sourceSha256", "rapierNativeVersion"]
            .iter()
            .any(|&key| source[key] != self.0.runtime[key])
        {
            return Err(conflict("fork_runtime_mismatch"));
        }
        let scene = saved["metadata"]["scene"].take();
        if !scene.is_object() {
            return Err(conflict("fork_scene_missing"));
        }
        let mut w = saved["frames"][0]["world"].take();
        if w["sceneId"] != scene["id"] {
            return Err(conflict("fork_invalid_snapshot"));
        }
        if restock {
            maintenance::restock(&mut w)?;
        } else if w["done"] == true {
            return Err(conflict("fork_finished_world"));
        }
        let sim = Simulation::restore(&w).map_err(|_| conflict("fork_invalid_snapshot"))?;
        let parent = json!({"sessionId":saved["sessionId"],"revision":revision,
            "sourceClosed":saved["closed"],"sourcePartialTail":saved["partialTail"]});
        let experiment = saved["metadata"]["experimentId"]
            .as_str()
            .map(str::to_owned);
        let (session, response) = Session::new(
            sim,
            scene,
            experiment,
            &self.0.runtime,
            Some(parent),
            self.0.dir.as_deref(),
            self.0.budget,
        )?;
        self.install(slot, session, None)?;
        Ok(json_bytes(201, response))
    }
}
