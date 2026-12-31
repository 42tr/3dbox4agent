//! Read a verified journal in one pass. Older World servers return a normal
//! JSON page for the same request. Both paths enforce the same artifact limits.
use super::{field, RunService, MAX_ARCHIVE_BYTES, MAX_ARCHIVE_FRAMES};
use anyhow::{bail, ensure, Context, Result};
use axum::{body::Bytes, http::header};
use serde_json::{
    json,
    value::{to_raw_value, RawValue},
    Value,
};
use std::time::Duration;
use tokio::sync::mpsc;

// Keep only the encoded frames between history pages. The byte limit and
// archive use exactly the same representation, without rebuilding a large DOM.
pub(super) struct ArchiveFrames {
    pub(super) first: i64,
    pub(super) start: Value,
    frames: Vec<Box<RawValue>>,
}

impl ArchiveFrames {
    pub(super) fn encode(&self, report: &Value, out: &mut dyn std::io::Write) -> Result<()> {
        use serde::ser::{SerializeMap, Serializer};
        let fields = report.as_object().context("invalid_archive_metadata")?;
        let mut serializer = serde_json::Serializer::new(out);
        let mut output = serializer.serialize_map(Some(fields.len()))?;
        // Preserve field ordering and the artifact digest used by older reports.
        for (key, value) in fields {
            if key == "frames" {
                output.serialize_entry(key, &self.frames)?;
            } else {
                output.serialize_entry(key, value)?;
            }
        }
        output.end()?;
        Ok(())
    }
}
struct Collector {
    through: i64,
    limit: usize,
    remaining: usize,
    first: Option<i64>,
    start: Value,
    frames: Vec<Box<RawValue>>,
    events: Option<usize>,
}

impl Collector {
    fn new(through: i64, byte_limit: usize) -> Self {
        Self {
            through,
            limit: MAX_ARCHIVE_FRAMES,
            remaining: byte_limit,
            first: None,
            start: Value::Null,
            frames: Vec::new(),
            events: None,
        }
    }

    fn after(&self) -> i64 {
        self.first.unwrap_or(0) + self.frames.len() as i64 - 1
    }

    fn push(&mut self, row: &mut Value, truncated: bool) -> Result<()> {
        let revision = row["revision"].as_i64().context("invalid_world_history")?;
        ensure!(
            (0..=self.through).contains(&revision),
            "invalid_world_history"
        );
        if self.first.is_some() || !truncated {
            ensure!(revision == self.after() + 1, "invalid_world_history");
        }
        let camera = row
            .get_mut("cameraFrames")
            .filter(|v| v.is_object())
            .map(Value::take);
        let world = row
            .get_mut("world")
            .filter(|w| w.is_object())
            .context("invalid_world_history")?;
        if let Some(camera) = camera {
            world["cameraFrames"] = camera;
        }
        if self.first.is_none() {
            self.first = Some(revision);
            self.start = json!({"revision":revision,"tick":world["tick"],
                "last_event_seq":world["events"].as_array().and_then(|events|events.last()).map(|e|&e["seq"])});
        }
        self.events = world["events"].as_array().map(Vec::len);
        let encoded = to_raw_value(world)?;
        self.remaining = self
            .remaining
            .checked_sub(encoded.get().len() + 1)
            .context("archive_too_large")?;
        ensure!(self.frames.len() < self.limit, "archive_too_large");
        self.frames.push(encoded);
        Ok(())
    }

    fn finish(self) -> Result<ArchiveFrames> {
        ensure!(self.after() == self.through, "invalid_world_history");
        Ok(ArchiveFrames {
            first: self.first.context("invalid_world_history")?,
            start: self.start,
            frames: self.frames,
        })
    }

    fn verify_end(&self, session: &str, meta: &Value) -> Result<()> {
        let last = meta["lastRecordedRevision"]
            .as_i64()
            .context("invalid_world_history")?;
        ensure!(
            meta["sessionId"] == session
                && meta["through"] == self.through
                && meta["frameCount"] == self.frames.len()
                && last >= self.through
                && (last > self.through || self.events.is_some_and(|n| meta["eventCount"] == n)),
            "invalid_world_history"
        );
        Ok(())
    }

    // Require the journal end record and a clean HTTP EOF. Do the JSON work
    // off the async executor and keep the queue bounded if parsing is slower.
    fn consume(
        mut self,
        session: &str,
        mut input: mpsc::Receiver<Option<Bytes>>,
    ) -> Result<ArchiveFrames> {
        let mut line = Vec::new();
        let mut bytes = 0;
        let mut ended = false;
        while let Some(chunk) = input.blocking_recv().context("invalid_world_history")? {
            bytes += chunk.len();
            ensure!(bytes <= MAX_ARCHIVE_BYTES + (2 << 20), "archive_too_large");
            for fragment in chunk.split_inclusive(|&b| b == b'\n') {
                ensure!(!ended, "invalid_world_history");
                line.extend_from_slice(fragment);
                if line.last() != Some(&b'\n') {
                    continue;
                }
                let mut entry: Value =
                    serde_json::from_slice(&line).context("invalid_world_history")?;
                if entry["type"] == "end" {
                    self.verify_end(session, &entry)?;
                    ended = true;
                } else {
                    self.push(&mut entry, false)?;
                }
                line.clear();
            }
        }
        ensure!(ended && line.is_empty(), "invalid_world_history");
        self.finish()
    }

    async fn receive(
        self,
        session: &str,
        mut response: reqwest::Response,
    ) -> Result<ArchiveFrames> {
        let (tx, rx) = mpsc::channel(4);
        let id = session.to_owned();
        let worker = tokio::task::spawn_blocking(move || self.consume(&id, rx));
        while let Ok(chunk) = response.chunk().await {
            let done = chunk.is_none();
            if tx.send(chunk).await.is_err() || done {
                break;
            }
        }
        drop(tx);
        worker.await?
    }
}

impl RunService {
    pub(super) async fn archive_frames(
        &self,
        run: &Value,
        through: i64,
        persisted: bool,
        byte_limit: usize,
    ) -> Result<ArchiveFrames> {
        let session = field(&run["session"], "id")?;
        let token = field(&run["session"], "admin_token")?;
        let mut collector = Collector::new(through, byte_limit);
        if super::maze::enabled(run) {
            collector.limit = super::GARDEN_ARCHIVE_FRAMES;
        }
        let mut initial = None;
        let root = if persisted {
            let root = format!("/event-journals/{session}/replay");
            let logs = if run["scene_id"] == super::maze::GARDEN && through > 300 {
                "&gardenLogs=1"
            } else {
                ""
            };
            // World verifies every recorded revision before sending any bytes.
            // Dense exploration runs can take more than 30 s to prepare, even
            // when the compact archive is well below the frame and byte limits.
            let timeout = if super::maze::enabled(run) && through > 1500 {
                Duration::from_secs(180)
            } else {
                Duration::from_secs(30)
            };
            let response = self
                .client
                .get(format!(
                    "{}{root}?archive=1&camera=0&through={through}{logs}",
                    self.world
                ))
                .bearer_auth(token)
                .timeout(timeout)
                .send()
                .await?;
            if response.status().as_u16() == 413 {
                bail!("archive_too_large")
            }
            ensure!(response.status().is_success(), "invalid_world_history");
            if response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|h| h.to_str().ok())
                .is_some_and(|v| v.split(';').next() == Some("application/x-ndjson"))
            {
                return collector.receive(session, response).await;
            }
            initial = Some(response.json::<Value>().await?);
            root
        } else {
            format!("/sessions/{session}/history")
        };
        loop {
            let mut page = if let Some(first) = initial.take() {
                first
            } else {
                let camera = if persisted { "&camera=0" } else { "" };
                let route = format!(
                    "{root}?after={}&through={through}&limit=64{camera}",
                    collector.after()
                );
                self.world("GET", &route, Some(token), None).await?
            };
            ensure!(
                page["sessionId"] == session
                    && page.get("through").is_none_or(|end| *end == through),
                "invalid_world_history"
            );
            let truncated = !persisted && page["truncated"] == true;
            let rows = page["frames"]
                .as_array_mut()
                .context("invalid_world_history")?;
            ensure!(!rows.is_empty(), "invalid_world_history");
            for row in rows {
                collector.push(row, truncated)?;
            }
            if collector.after() == through {
                return collector.finish();
            }
            ensure!(
                page["nextAfter"] == collector.after(),
                "invalid_world_history"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const ONE: &str = "{\"revision\":0,\"world\":{\"tick\":0,\"events\":[],\"note\":\"世界\"}}\n";
    const END:&str="{\"type\":\"end\",\"through\":0,\"sessionId\":\"id\",\"lastRecordedRevision\":0,\"frameCount\":1,\"eventCount\":0}\n";

    fn read(body: &str, complete: bool, limit: usize) -> Result<ArchiveFrames> {
        let (tx, rx) = mpsc::channel(body.len() + 1);
        for b in body.bytes() {
            tx.try_send(Some(Bytes::from(vec![b]))).unwrap();
        }
        if complete {
            tx.try_send(None).unwrap();
        }
        drop(tx);
        Collector::new(0, limit).consume("id", rx)
    }

    #[test]
    fn stream_needs_an_exact_footer_and_transport_completion() {
        let body = format!("{ONE}{END}");
        let result = read(&body, true, 1024).unwrap();
        assert_eq!(result.first, 0);
        assert!(result.frames[0].get().contains("世界"));
        assert!(read(&body, false, 1024).is_err());
        assert!(read(&body, true, 5).is_err());
        for bad in [
            ONE.to_owned(),
            END.to_owned(),
            body.trim_end().to_owned(),
            format!("{body}{ONE}"),
            body.replace("\"id\"", "\"other\""),
            body.replace("revision\":0", "revision\":1"),
            body.replace("eventCount\":0", "eventCount\":1"),
            body.replace("through\":0", "through\":1"),
            body.replace("frameCount\":1", "frameCount\":2"),
        ] {
            assert!(read(&bad, true, 1024).is_err(), "{bad}");
        }
    }
}
