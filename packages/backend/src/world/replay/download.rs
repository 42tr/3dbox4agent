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
    permit: OwnedSemaphorePermit,
}

impl Download {
    pub(super) fn new(camera: Option<&str>, permit: OwnedSemaphorePermit) -> Self {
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
        if revision >= MAX_FRAMES {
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
