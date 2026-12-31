//! Spool at most one encoded frame at a time. No response can escape before
//! the journal's final hash, event sequence and committed boundary are checked.
use super::camera;
use crate::common::*;
use axum::{body::Body, http::header, response::Response};
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::Value;
use std::{
    fs::File,
    io::{BufWriter, Seek, Write},
};
use tokio::sync::OwnedSemaphorePermit;
use tokio_util::io::ReaderStream;

// The final artifact has its own 50 MiB limit. Allow room on the wire for
// revision numbers, record delimiters and journal metadata.
const MAX_WIRE: usize = 52 << 20;
const MAX_FRAMES: u64 = 5000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Frame<'a> {
    revision: u64,
    world: &'a Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    camera_frames: Option<&'a Value>,
}

enum CameraMode {
    Omit,
    EveryFrame,
    Sampled,
}

pub(super) struct Download {
    file: Option<BufWriter<File>>,
    length: usize,
    mode: CameraMode,
    cameras: Value,
    geometry: u64,
    garden_through: Option<u64>,
    event_count: usize,
    settled_actions: usize,
    permit: OwnedSemaphorePermit,
}

impl Download {
    pub(super) fn new(
        camera: Option<&str>,
        garden_through: Option<u64>,
        permit: OwnedSemaphorePermit,
    ) -> Self {
        Self {
            file: None,
            length: 0,
            mode: match camera {
                Some("0") => CameraMode::Omit,
                Some("sampled") => CameraMode::Sampled,
                _ => CameraMode::EveryFrame,
            },
            cameras: Value::Null,
            geometry: 0,
            garden_through,
            event_count: 0,
            settled_actions: 0,
            permit,
        }
    }

    fn push(&mut self, bytes: &[u8]) -> Api<()> {
        self.length += bytes.len() + 1;
        if self.length > MAX_WIRE {
            return Err(err(413, "archive_too_large"));
        }
        // Open an anonymous file only after authenticating the journal.
        if self.file.is_none() {
            self.file = Some(BufWriter::new(tempfile::tempfile().map_err(internal)?));
        }
        let writer = self.file.as_mut().unwrap();
        writer
            .write_all(bytes)
            .and_then(|_| writer.write_all(b"\n"))
            .map_err(internal)
    }

    pub(super) fn frame(&mut self, revision: u64, world: &Value) -> Api<()> {
        let limit = if self.garden_through.is_some() && world["sceneId"] == box_physics::GARDEN_MAZE_ID {
            5402 // initial frame + 3600 ticks + 1800 actions + exit assignment
        } else {
            MAX_FRAMES
        };
        if revision >= limit {
            return Err(err(413, "archive_frame_limit"));
        }
        // The live renderer samples each camera on its own tick interval.
        // A geometry edit invalidates every previous view, even at the same tick.
        match self.mode {
            CameraMode::Omit => {}
            CameraMode::EveryFrame => self.cameras = camera::capture(world, &Value::Null),
            CameraMode::Sampled => {
                let geometry = u(&world["geometryEdits"]["revision"]);
                if revision == 0 || geometry != self.geometry {
                    self.cameras = camera::capture(world, &Value::Null);
                } else if camera::refresh_due(world) {
                    self.cameras = camera::capture(world, &self.cameras);
                }
                self.geometry = geometry;
            }
        }
        // A long manually driven tour has hundreds of short moves. Repeating
        // both append-only logs on every revision would lose the start of the
        // run to the archive size cap. Keep the first and last frames standalone.
        let compact;
        let world = if self.garden_through.is_some_and(|end| revision < end)
            && world["sceneId"] == box_physics::GARDEN_MAZE_ID
        {
            let events = array(&world["events"]);
            let actions = array(&world["actions"]);
            let e = self.event_count;
            let a = self.settled_actions;
            self.event_count = events.len();
            // The in-flight suffix must stay live. A submitted move can gain
            // positions and results over several ticks before it settles.
            self.settled_actions = actions
                .iter()
                .take_while(|row| {
                    matches!(
                        s(&row["status"]),
                        "completed" | "failed" | "rejected" | "cancelled"
                    )
                })
                .count();
            if (e > 0 || a > 0) && e <= events.len() && a <= self.settled_actions {
                let mut row = Value::Object(
                    world
                        .as_object()
                        .unwrap()
                        .iter()
                        .filter(|(k, _)| k.as_str() != "events" && k.as_str() != "actions")
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect(),
                );
                row["logPrefix"] = serde_json::json!({"events":e, "actions":a});
                row["events"] = Value::Array(events[e..].to_vec());
                row["actions"] = Value::Array(actions[a..].to_vec());
                compact = row;
                &compact
            } else {
                world
            }
        } else {
            world
        };
        self.push(&encode(&Frame {
            revision,
            world,
            camera_frames: (!self.cameras.is_null()).then_some(&self.cameras),
        }))
    }

    pub(super) fn finish(mut self, metadata: Value) -> Api {
        self.push(&encode(&metadata))?;
        let mut file = self.file.unwrap().into_inner().map_err(internal)?;
        file.rewind().map_err(internal)?;
        let mut chunks = ReaderStream::with_capacity(tokio::fs::File::from_std(file), 65536);
        let body = Body::from_stream(async_stream::stream! {
            // Bound disk use even with slow or disconnected readers.
            let _permit = self.permit;
            while let Some(chunk) = chunks.next().await { yield chunk }
        });
        Ok(Response::builder()
            .header(header::CONTENT_TYPE, "application/x-ndjson; charset=utf-8")
            .header(header::CONTENT_LENGTH, self.length)
            .body(body)
            .unwrap())
    }
}
