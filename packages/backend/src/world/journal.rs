//! Version 1 events and version 2 replay journals. Each segment is published
//! with a durable first record. Only the final segment can have a partial tail.
use super::delta;
use crate::common::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use flate2::{read::DeflateDecoder, write::DeflateEncoder, Compression};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::SystemTime,
};
use uuid::Uuid;

#[cfg(any(target_os = "macos", test))]
mod macos;
#[cfg(target_os = "macos")]
use macos::append as append_file;
#[cfg(not(target_os = "macos"))]
fn append_file(file: &mut File, bytes: &[u8]) -> io::Result<()> {
    file.write_all(bytes)?;
    file.sync_all()
}

const MAX_SEGMENT: usize = 64 << 20;
const MAX_SNAPSHOT: usize = 16 << 20;
const MAX_PAGE: usize = 8 << 20;
const FULL_INTERVAL: u64 = 64;
const MAX_ANCHORS: usize = 80;
fn corrupt() -> ApiError {
    err(500, "journal_corrupt")
}
fn io_error(e: io::Error) -> ApiError {
    if matches!(e.raw_os_error(), Some(libc::ENOSPC | libc::EDQUOT)) {
        err(507, "journal_storage_full")
    } else {
        err(503, "journal_io_error")
    }
}
fn segment(dir: &Path, id: &str, index: usize) -> PathBuf {
    dir.join(if index == 0 {
        format!("{id}.jsonl")
    } else {
        format!("{id}.jsonl.{index:08}")
    })
}
fn digest(head: &str, payload: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(head);
    h.update(b"\n");
    h.update(payload);
    hex(&h.finalize())
}
fn publish(file: &Path, buf: &[u8]) -> io::Result<File> {
    let dir = file.parent().unwrap();
    let tmp = dir.join(format!("{}.tmp", Uuid::new_v4()));
    let mut out = create_file(&tmp)?;
    let result = (|| {
        out.write_all(buf)?;
        out.sync_all()?;
        fs::hard_link(&tmp, file)?;
        #[cfg(unix)]
        if let Err(e) = File::open(dir).and_then(|d| d.sync_all()) {
            let _ = fs::remove_file(file);
            return Err(e);
        }
        Ok(out)
    })();
    let _ = fs::remove_file(tmp);
    result
}
// An immutable end position captured under the live session lock. Replay
// may decompress and validate many frames. Writers can append or rotate
// segments while that work runs, without exposing uncommitted bytes.
pub(super) struct Checkpoint {
    index: usize,
    bytes: u64,
    head: String,
    verified: Arc<Mutex<Verified>>,
    pub healthy: bool,
}

// Cache only verification metadata, never a decoded world or a file handle.
// Each cache belongs to one live journal and one exact committed boundary.
#[derive(Default)]
struct Verified {
    head: String,
    frames: BTreeMap<u64, EventPrefix>,
}

#[derive(Clone)]
struct EventPrefix {
    count: usize,
    digest: Option<String>,
}
impl EventPrefix {
    fn from_world(world: &Value, encoder: &mut FrameEncoder) -> Self {
        let count = array(&world["events"]).len();
        Self {
            count,
            digest: (count > 0).then(|| encoder.event_digest(array(&world["events"]))),
        }
    }
}
impl Checkpoint {
    fn anchor(&self, target: u64) -> Option<(u64, EventPrefix)> {
        let cache = self.verified.lock().unwrap();
        if cache.head != self.head {
            return None;
        }
        cache
            .frames
            .range(..=target)
            .next_back()
            .map(|(&rev, prior)| (rev, prior.clone()))
    }

    fn remember(&self, frames: BTreeMap<u64, EventPrefix>) {
        if frames.is_empty() {
            return;
        }
        let mut cache = self.verified.lock().unwrap();
        if cache.head != self.head {
            cache.frames.clear();
            cache.head.clone_from(&self.head);
        }
        cache.frames.extend(frames);
        while cache.frames.len() > MAX_ANCHORS {
            cache.frames.pop_first();
        }
    }
}

pub struct Journal {
    encoder: FrameEncoder,
    dir: PathBuf,
    id: String,
    index: usize,
    file: Option<File>,
    head: String,
    verified: Arc<Mutex<Verified>>,
    bytes: usize,
    pub count: usize,
    pub snapshots: bool,
    pub failure: Option<ApiError>,
    closed: bool,
    segment_bytes: usize,
}
impl Journal {
    pub fn open(dir: &Path, id: &str, admin: &str, metadata: Value, snapshots: bool) -> Api<Self> {
        private_dir(dir).map_err(io_error)?;
        let mut j = Self {
            encoder: FrameEncoder::default(),
            dir: dir.into(),
            id: id.into(),
            index: 0,
            file: None,
            head: "0".repeat(64),
            verified: Arc::default(),
            bytes: 0,
            count: 0,
            snapshots,
            failure: None,
            closed: false,
            segment_bytes: MAX_SEGMENT,
        };
        j.write(json!({"type":"header","version":if snapshots{2}else{1},"sessionId":id,"adminHash":admin,"metadata":metadata}))?;
        Ok(j)
    }
    pub(super) fn checkpoint(&self) -> Checkpoint {
        Checkpoint {
            index: self.index,
            bytes: self.bytes as u64,
            head: self.head.clone(),
            verified: self.verified.clone(),
            healthy: self.failure.is_none(),
        }
    }
    fn write(&mut self, payload: Value) -> Api<()> {
        // Hash exactly the bytes we publish. Both surrounding fields are
        // fixed-width lowercase hex, so no second payload serialization or
        // allocation of a cloned JSON tree is needed.
        let encoded = encode(&payload);
        let next = digest(&self.head, &encoded);
        let mut line = Vec::with_capacity(encoded.len() + 166);
        line.extend_from_slice(br#"{"previous":""#);
        line.extend_from_slice(self.head.as_bytes());
        line.extend_from_slice(br#"","payload":"#);
        line.extend_from_slice(&encoded);
        line.extend_from_slice(br#","hash":""#);
        line.extend_from_slice(next.as_bytes());
        line.extend_from_slice(b"\"}\n");
        if line.len() > self.segment_bytes {
            return Err(err(413, "journal_record_too_large"));
        }
        let rotate = self.bytes + line.len() > self.segment_bytes;
        let index = self.index + usize::from(rotate);
        if index > 99_999_999 {
            return Err(err(507, "journal_segment_limit"));
        }
        journal_io(|| -> Api<()> {
            if self.file.is_none() || rotate {
                // Only change the committed position after publication.
                let file =
                    publish(&segment(&self.dir, &self.id, index), &line).map_err(io_error)?;
                self.file = Some(file);
                self.index = index;
                self.bytes = 0;
            } else if let Some(file) = self.file.as_mut() {
                if let Err(e) = append_file(file, &line) {
                    let _ = file.set_len(self.bytes as u64);
                    let _ = file.seek(SeekFrom::End(0));
                    let _ = file.sync_all();
                    return Err(io_error(e));
                }
            }
            Ok(())
        })?;
        self.head = next;
        self.bytes += line.len();
        Ok(())
    }
    pub fn append(
        &mut self,
        revision: u64,
        w: &Value,
        full: &[u8],
        patch: Option<&Value>,
    ) -> Api<()> {
        if self.failure.is_some() || self.closed {
            return Err(err(503, "journal_unavailable"));
        }
        let append = (|| {
            let events = array(&w["events"]).get(self.count..).ok_or_else(corrupt)?;
            if events
                .iter()
                .enumerate()
                .any(|(i, e)| e["seq"] != self.count + i + 1)
            {
                return Err(corrupt());
            }
            if self.snapshots {
                if full.len() > MAX_SNAPSHOT {
                    return Err(err(413, "snapshot_too_large"));
                }
                let patch = patch.filter(|_| revision % FULL_INTERVAL != 0).map(encode);
                let (encoding, raw) = match patch.as_deref() {
                    Some(delta) if delta.len() < full.len() => ("delta", delta),
                    _ => ("full", full),
                };
                let mut packed = DeflateEncoder::new(Vec::new(), Compression::new(4));
                packed.write_all(raw).map_err(io_error)?;
                let world_hash = hash(self.encoder.encode(w));
                self.write(json!({"type":"frame","revision":revision,"events":events,"encoding":encoding,"rawBytes":raw.len(),"worldHash":world_hash,"data":STANDARD.encode(packed.finish().map_err(io_error)?)}))?;
            } else if !events.is_empty() {
                self.write(json!({"type":"events","revision":revision,"events":events}))?;
            }
            self.count += events.len();
            Ok(())
        })();
        if let Err(ref e) = append {
            self.failure = Some(e.clone());
            self.file = None;
        }
        append
    }
    pub fn close(&mut self, revision: u64, reason: &str) {
        if !self.closed && self.failure.is_none() {
            if let Err(e)=self.write(json!({"type":"closed","revision":revision,"eventCount":self.count,"reason":reason})){self.failure=Some(e)}
        }
        self.closed = true;
        self.file = None;
    }
    pub fn info(&self) -> Value {
        let mut info = json!({"enabled":true,"healthy":self.failure.is_none(),"eventCount":self.count,"snapshots":self.snapshots});
        if let Some(e) = &self.failure {
            info["error"] = e.code().into()
        }
        info
    }
}

fn decode_frame(p: &Value, w: &mut Value, prior: &EventPrefix, encoder: &mut FrameEncoder) -> Api<usize> {
    let n = p["rawBytes"]
        .as_u64()
        .filter(|n| (1..=MAX_SNAPSHOT as u64).contains(n))
        .ok_or_else(corrupt)?;
    let data = STANDARD.decode(s(&p["data"])).map_err(|_| corrupt())?;
    let mut buf = Vec::with_capacity(n as usize);
    DeflateDecoder::new(&data[..])
        .take(n + 1)
        .read_to_end(&mut buf)
        .map_err(|_| corrupt())?;
    if buf.len() != n as usize {
        return Err(corrupt());
    }
    let value: Value = crate::unicode::decode(&buf).map_err(|_| corrupt())?;
    match p["encoding"].as_str() {
        Some("full") => *w = value,
        Some("delta") if w.is_object() => delta::apply(w, &value).ok_or_else(corrupt)?,
        _ => return Err(corrupt()),
    }
    let events = w["events"].as_array().ok_or_else(corrupt)?;
    if events.get(prior.count..) != p["events"].as_array().map(Vec::as_slice) {
        return Err(corrupt());
    }
    if let Some(expected) = &prior.digest {
        if *expected != encoder.event_digest(&events[..prior.count]) {
            return Err(corrupt());
        }
    }
    let bytes = encoder.encode(w);
    if hash(&bytes) != p["worldHash"] {
        return Err(corrupt());
    }
    Ok(bytes.len())
}

pub struct Page {
    pub after: i64,
    pub limit: usize,
    pub through: Option<u64>,
    pub replay: bool,
}
impl Page {
    pub fn parse(q: &HashMap<String, String>, replay: bool) -> Api<Self> {
        let code = if replay {
            "invalid_replay_cursor"
        } else {
            "invalid_journal_cursor"
        };
        let after = q
            .get("after")
            .map_or(if replay { "-1" } else { "0" }, String::as_str)
            .parse::<i64>()
            .map_err(|_| bad(code))?;
        let limit = q
            .get("limit")
            .map_or(if replay { "25" } else { "100" }, String::as_str)
            .parse::<usize>()
            .map_err(|_| bad(code))?;
        let through = if replay {
            q.get("through")
                .map(|v| v.parse::<u64>())
                .transpose()
                .map_err(|_| bad(code))?
        } else {
            None
        };
        if after < if replay { -1 } else { 0 }
            || after > 9_007_199_254_740_991
            || limit == 0
            || limit > if replay { 100 } else { 500 }
            || through.is_some_and(|n| n > 9_007_199_254_740_991 || after > n as i64)
        {
            return Err(bad(code));
        }
        Ok(Self {
            after,
            limit,
            through,
            replay,
        })
    }
}
fn open_read(path: &Path, index: usize) -> Api<File> {
    let mut opts = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    opts.read(true).open(path).map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound && index == 0 {
            err(404, "journal_not_found")
        } else {
            corrupt()
        }
    })
}
pub(super) type FrameSink<'a> = dyn FnMut(u64, &Value) -> Api<()> + 'a;

// Both random pages and complete downloads pass through the same reader.
// A sink must keep its output private until this function verifies the tail.
pub(super) fn page(
    dir: &Path,
    id: &str,
    admin: &str,
    request: Page,
    committed: Option<&Checkpoint>,
    mut sink: Option<&mut FrameSink<'_>>,
) -> Api<Value> {
    if !uuid(id) {
        return Err(bad("invalid_journal_id"));
    }
    let segments = if let Some(end) = committed {
        end.index
    } else {
        let prefix = format!("{id}.jsonl.");
        fs::read_dir(dir)
            .map_err(|e| {
                if e.kind() == io::ErrorKind::NotFound {
                    err(404, "journal_not_found")
                } else {
                    io_error(e)
                }
            })?
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .strip_prefix(&prefix)
                    .is_some_and(|s| s.len() == 8 && s.bytes().all(|c| c.is_ascii_digit()))
            })
            .count()
    };
    let mut head = "0".repeat(64);
    let mut meta = Value::Null;
    let (mut version, mut revision, mut count, mut frame) = (0u64, 0u64, 0u64, -1i64);
    let mut reason = None;
    let mut partial = false;
    let mut world = Value::Null;
    let mut encoder = FrameEncoder::default();
    let mut page = Vec::new();
    let mut bytes = 0;
    let mut full = false;
    let resume = committed
        .filter(|_| request.replay && request.after >= 0 && sink.is_none())
        .and_then(|end| end.anchor(request.after as u64 + 1));
    let mut verified = BTreeMap::new();
    for i in 0..=segments {
        if reason.is_some() || partial {
            return Err(corrupt());
        }
        let file = open_read(&segment(dir, id, i), i)?;
        let stat = file.metadata().map_err(io_error)?;
        if !stat.is_file() || stat.len() > MAX_SEGMENT as u64 {
            return Err(corrupt());
        }
        let length = match committed {
            Some(end) if i == end.index => {
                if stat.len() < end.bytes {
                    return Err(corrupt());
                }
                end.bytes
            }
            _ => stat.len(),
        };
        let mut reader = BufReader::new(file.take(length));
        let mut line = Vec::new();
        let mut rows = 0;
        loop {
            line.clear();
            if reader.read_until(b'\n', &mut line).map_err(io_error)? == 0 {
                break;
            }
            if line.last() != Some(&b'\n') {
                partial = true;
                break;
            }
            if reason.is_some() {
                return Err(corrupt());
            }
            rows += 1;
            let row: Value = crate::unicode::decode(&line).map_err(|_| corrupt())?;
            let p = &row["payload"];
            if row["previous"] != head || row["hash"] != digest(&head, &encode(p)) {
                return Err(corrupt());
            }
            head = s(&row["hash"]).into();
            if version == 0 {
                version = p["version"]
                    .as_u64()
                    .filter(|n| matches!(n, 1 | 2))
                    .ok_or_else(corrupt)?;
                if p["type"] != "header" || p["sessionId"] != id || !hex_id(s(&p["adminHash"])) {
                    return Err(corrupt());
                }
                if !same(admin, s(&p["adminHash"])) {
                    return Err(auth_error());
                }
                meta = p["metadata"].clone();
                continue;
            }
            revision = p["revision"]
                .as_u64()
                .filter(|n| *n >= revision)
                .ok_or_else(corrupt)?;
            if p["type"] == "closed" {
                if p["eventCount"] != count
                    || version == 2 && revision as i64 != frame
                    || !matches!(
                        p["reason"].as_str(),
                        Some("deleted" | "expired" | "server_shutdown")
                    )
                {
                    return Err(corrupt());
                }
                reason = Some(p["reason"].clone());
                continue;
            }
            let events = p["events"].as_array().ok_or_else(corrupt)?;
            if version == 1 {
                if p["type"] != "events" || events.is_empty() {
                    return Err(corrupt());
                }
            } else {
                if p["type"] != "frame" || revision as i64 != frame + 1 {
                    return Err(corrupt());
                }
                frame += 1;
            }
            for e in events {
                count += 1;
                if e["seq"] != count {
                    return Err(corrupt());
                }
                if !request.replay && page.len() < request.limit && count as i64 > request.after {
                    page.push(json!({"revision":revision,"event":e}))
                }
            }
            if request.replay
                && version == 2
                && !full
                && (sink.is_some() || page.len() < request.limit)
                && request.through.is_none_or(|t| revision <= t)
            {
                // Even on a warm seek every row, event sequence and segment
                // link above is checked, and the final head must still match.
                if resume.as_ref().is_some_and(|(rev, _)| revision < *rev) {
                    continue;
                }
                let prior = match &resume {
                    Some((rev, prefix)) if *rev == revision => {
                        if p["encoding"] != "full" || prefix.count + events.len() != count as usize
                        {
                            return Err(corrupt());
                        }
                        prefix.clone()
                    }
                    _ => EventPrefix::from_world(&world, &mut encoder),
                };
                let size = decode_frame(p, &mut world, &prior, &mut encoder)?;
                if committed.is_some()
                    && revision > 0
                    && revision % FULL_INTERVAL == 0
                    && p["encoding"] == "full"
                {
                    verified.insert(revision, prior);
                    if verified.len() > MAX_ANCHORS {
                        verified.pop_first();
                    }
                }
                if frame <= request.after {
                    continue;
                }
                if let Some(emit) = sink.as_mut() {
                    emit(revision, &world)?;
                    continue;
                }
                if size > MAX_PAGE {
                    return Err(err(413, "snapshot_page_too_large"));
                }
                bytes += size;
                if bytes > MAX_PAGE {
                    full = true
                } else {
                    page.push(json!({"revision":revision,"world":world}))
                }
            }
        }
        if rows == 0 {
            return Err(corrupt());
        }
    }
    if committed.is_some_and(|end| end.head != head || partial) {
        return Err(corrupt());
    }
    let mut result = json!({"version":version,"sessionId":id,"metadata":meta,"eventCount":count,"lastRecordedRevision":revision,"closed":reason.is_some(),"closeReason":reason,"partialTail":partial,"snapshots":version==2});
    if request.replay {
        if version != 2 {
            return Err(conflict("snapshots_not_recorded"));
        }
        if frame < 0 {
            return Err(conflict("snapshot_not_available"));
        }
        let end = request.through.unwrap_or(revision);
        if end > revision || request.after > end as i64 {
            return Err(bad("invalid_replay_revision"));
        }
        if let Some(boundary) = committed {
            boundary.remember(verified);
        }
        result["through"] = end.into();
        if sink.is_some() {
            result["frameCount"] = (end + 1).into();
            result["type"] = "end".into();
            return Ok(result);
        }
        let last = page
            .last()
            .map_or(request.after, |v| u(&v["revision"]) as i64);
        result["nextAfter"] = json!((last < end as i64).then_some(last));
        result["frames"] = Value::Array(page);
    } else {
        result["nextAfter"] = json!(page
            .last()
            .map(|e| u(&e["event"]["seq"]))
            .filter(|&n| n < count));
        result["events"] = Value::Array(page);
    }
    Ok(result)
}
pub fn sweep(dir: &Path, cutoff: SystemTime, active: &HashSet<String>) -> io::Result<()> {
    let mut groups: HashMap<String, Vec<PathBuf>> = HashMap::new();
    for entry in fs::read_dir(dir)?.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some((id, tail)) = name.split_once(".jsonl") else {
            continue;
        };
        if !uuid(id)
            || active.contains(id)
            || !(tail.is_empty()
                || tail.len() == 9
                    && tail.starts_with('.')
                    && tail[1..].bytes().all(|c| c.is_ascii_digit()))
        {
            continue;
        }
        groups.entry(id.into()).or_default().push(entry.path());
    }
    for files in groups.into_values() {
        if files.iter().all(|f| {
            f.metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|t| t < cutoff)
        }) {
            for file in files {
                let _ = fs::remove_file(file);
            }
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warm_seek_keeps_prefix_validation_and_is_scoped_to_one_commit() {
        let temp = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let admin = hash("admin");
        let mut j = Journal::open(temp.path(), &id, &admin, json!({}), true).unwrap();
        j.segment_bytes = 4096;
        let mut w = json!({"tick":0,"events":[],"data":"test".repeat(256)});
        for revision in 0..=130 {
            let old = w.clone();
            w["tick"] = revision.into();
            if revision % 32 == 0 {
                w["events"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"seq":revision/32+1,"tick":revision}));
            }
            j.append(revision, &w, &encode(&w), Some(&delta::diff(&old, &w)))
                .unwrap();
        }
        let end = j.checkpoint();
        assert!(end.index > 0);
        assert!(end.anchor(130).is_none());
        let read = |boundary: &Checkpoint, after| {
            page(
                temp.path(),
                &id,
                &admin,
                Page {
                    after,
                    limit: 5,
                    through: None,
                    replay: true,
                },
                Some(boundary),
                None,
            )
        };
        let cold = read(&end, 125).unwrap();
        assert_eq!(cold["frames"][4]["world"], w);
        assert_eq!(end.anchor(126).unwrap().0, 64);
        assert_eq!(end.anchor(128).unwrap().0, 128);
        assert_eq!(read(&j.checkpoint(), 125).unwrap(), cold);
        assert_eq!(read(&end, 127).unwrap()["frames"][0], cold["frames"][2]);
        // The first segment remains covered even when no prior patches need decoding.
        let path = segment(temp.path(), &id, 0);
        let original = fs::read_to_string(&path).unwrap();
        let damaged = original.replacen("\"revision\":0", "\"revision\":1", 1);
        assert_ne!(damaged, original);
        fs::write(&path, damaged).unwrap();
        assert_eq!(read(&end, 127).unwrap_err().code(), "journal_corrupt");
        fs::write(path, original).unwrap();
        w["tick"] = 131.into();
        j.append(131, &w, &encode(&w), None).unwrap();
        assert!(j.checkpoint().anchor(130).is_none());
        assert_eq!(read(&end, 125).unwrap(), cold);
        assert_eq!(read(&j.checkpoint(), 130).unwrap()["frames"][0]["world"], w);
    }

    #[test]
    fn checkpoint_reads_only_committed_bytes_across_appends_and_rotation() {
        let temp = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let admin = hash("admin");
        let mut j = Journal::open(temp.path(), &id, &admin, json!({}), true).unwrap();
        let replay = |boundary: &Checkpoint| {
            page(
                temp.path(),
                &id,
                &admin,
                Page {
                    after: -1,
                    limit: 10,
                    through: None,
                    replay: true,
                },
                Some(boundary),
                None,
            )
        };
        let mut w = json!({"events":[],"tick":0});
        j.append(0, &w, &encode(&w), None).unwrap();
        let first = j.checkpoint();
        w["tick"] = 1.into();
        j.append(1, &w, &encode(&w), None).unwrap();
        let second = j.checkpoint();
        assert_eq!(first.index, second.index);
        j.segment_bytes = j.bytes;
        w["tick"] = 2.into();
        j.append(2, &w, &encode(&w), None).unwrap();
        let third = j.checkpoint();
        assert_eq!(third.index, 1);
        j.close(2, "deleted");
        for (last, boundary) in [&first, &second, &third].into_iter().enumerate() {
            let read = replay(boundary).unwrap();
            assert_eq!(read["through"], last);
            assert_eq!(read["frames"][last]["world"]["tick"], last);
            assert_eq!(read["closed"], false);
        }
        let file = OpenOptions::new()
            .write(true)
            .open(segment(temp.path(), &id, 0))
            .unwrap();
        file.set_len(first.bytes - 1).unwrap();
        assert_eq!(replay(&first).unwrap_err().code(), "journal_corrupt");
    }

    #[test]
    fn journal_rotates_authenticates_and_rejects_damage() {
        let tmp = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let secret = hash("admin");
        let mut j = Journal::open(tmp.path(), &id, &secret, json!({}), true).unwrap();
        j.segment_bytes = 600;
        let mut w = json!({"tick":0,"events":[],"data":"sample".repeat(100)});
        j.append(0, &w, &encode(&w), None).unwrap();
        let old = w.clone();
        w["tick"] = 1.into();
        w["events"] = json!([{"seq":1,"tick":1}]);
        j.append(1, &w, &encode(&w), Some(&delta::diff(&old, &w)))
            .unwrap();
        j.close(1, "deleted");
        let read = |token: &str| {
            page(
                tmp.path(),
                &id,
                token,
                Page {
                    after: -1,
                    limit: 5,
                    through: None,
                    replay: true,
                },
                None,
                None,
            )
        };
        assert_eq!(read("wrong").unwrap_err().0, 401);
        let p = read(&secret).unwrap();
        assert_eq!(p["frames"][1]["world"], w);
        assert_eq!(p["closed"], true);
        fs::write(segment(tmp.path(), &id, 1), b"bad\n").unwrap();
        assert_eq!(read(&secret).unwrap_err().code(), "journal_corrupt");
    }
}

#[cfg(test)]
#[path = "journal_failure_tests.rs"]
mod failure_tests;
