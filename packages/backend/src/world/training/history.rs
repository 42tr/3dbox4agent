use super::super::storage::{data, text, timestamp, Store};
use super::{
    compatible,
    flight::{Checkpoint, Flight},
    leaderboard, SAFE,
};
use crate::common::*;
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::{Read, Write},
    path::Path,
};

const SCHEMA:&str="CREATE TABLE IF NOT EXISTS training_attempts(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,revision INTEGER NOT NULL,finalized INTEGER NOT NULL,summary TEXT NOT NULL,body BLOB NOT NULL);
 CREATE INDEX IF NOT EXISTS training_attempts_created ON training_attempts(created_at DESC,id DESC);";
const MAX_RAW: usize = 12 << 20;
const MAX_BYTES: usize = 256 << 20;
const MAX_ATTEMPTS: usize = 500;
const COLUMNS: &str = "id,created_at,updated_at,revision,finalized,summary";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Envelope<'a> {
    pub format: &'static str,
    pub clock: &'a str,
    pub engine_hash: &'a str,
    pub course_hash: &'a str,
    pub course_reference: &'a Value,
    pub course_source: &'a str,
    pub runtime: Checkpoint<'a>,
}
pub struct History(Store);
fn missing_attempt() -> ApiError {
    err(404, "attempt_not_found")
}
fn changed() -> ApiError {
    err(412, "history_revision_conflict")
}
fn invalid() -> ApiError {
    err(422, "history_record_invalid")
}
fn describe(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut v = data(&row.get::<_, String>(5)?).map_err(|_| rusqlite::Error::InvalidQuery)?;
    extend(
        &mut v,
        json!({"id":row.get::<_,String>(0)?,"createdAt":row.get::<_,String>(1)?,
        "updatedAt":row.get::<_,String>(2)?,"revision":row.get::<_,u64>(3)?,"finalized":row.get::<_,bool>(4)?}),
    );
    Ok(v)
}
fn load(db: &Connection, id: &str) -> Api<(Value, Vec<u8>)> {
    db.query_row(
        &format!("SELECT {COLUMNS},body FROM training_attempts WHERE id=?1"),
        [id],
        |r| Ok((describe(r)?, r.get(6)?)),
    )
    .optional()
    .map_err(internal)?
    .ok_or_else(missing_attempt)
}
fn inflate(bytes: Vec<u8>) -> Api<Value> {
    let mut buf = Vec::new();
    GzDecoder::new(bytes.as_slice())
        .take(MAX_RAW as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|_| invalid())?;
    if buf.len() > MAX_RAW {
        return Err(invalid());
    }
    crate::unicode::decode(&buf).map_err(|_| invalid())
}
fn report(row: Value, mut saved: Value) -> Api<Value> {
    let run = Flight::restore(saved["runtime"].take()).map_err(|_| invalid())?;
    let mut report = run.report();
    extend(
        &mut report,
        select(
            &saved,
            &[
                "engineHash",
                "courseHash",
                "courseReference",
                "courseSource",
            ],
        ),
    );
    report["history"] = select(&row, &["id", "createdAt", "outcome", "reason"]);
    Ok(report)
}
fn persisted(mut v: Value) -> Value {
    let resumable = v["finalized"] != true && compatible(s(&v["engineHash"]), &Value::Null);
    extend(&mut v, json!({"active":false,"resumable":resumable}));
    v
}
impl History {
    pub fn new(dir: &Path) -> anyhow::Result<Self> {
        Ok(Self(Store::open(dir, "history.sqlite3", SCHEMA)?))
    }
    pub fn usage(&self) -> Api<Value> {
        let (count, bytes): (u64, u64) = self
            .0
            .db()
            .query_row(
                "SELECT COUNT(*),COALESCE(SUM(length(body)),0) FROM training_attempts",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(internal)?;
        Ok(
            json!({"count":count,"bytes":bytes,"maxAttempts":MAX_ATTEMPTS,"maxBytes":MAX_BYTES,"diskBytes":self.0.bytes()}),
        )
    }
    pub fn get(&self, id: &str) -> Api<(Value, Value)> {
        let (row, blob) = load(&self.0.db(), id)?;
        Ok((row, inflate(blob)?))
    }
    pub fn summary(&self, id: &str) -> Api<Value> {
        let row = self
            .0
            .db()
            .query_row(
                &format!("SELECT {COLUMNS} FROM training_attempts WHERE id=?1"),
                [id],
                describe,
            )
            .optional()
            .map_err(internal)?
            .ok_or_else(missing_attempt)?;
        Ok(persisted(row))
    }
    pub fn report(&self, id: &str) -> Api<Value> {
        let (row, saved) = self.get(id)?;
        report(row, saved)
    }
    pub fn save(
        &self,
        id: &str,
        created: &str,
        body: &Envelope<'_>,
        summary: &Value,
        finalized: bool,
    ) -> Api<(u64, String, bool)> {
        // Frame serialization and compression happen before the write lock.
        let bytes = encode(body);
        if bytes.len() > MAX_RAW {
            return Err(err(413, "history_record_too_large"));
        }
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&bytes).map_err(internal)?;
        let compressed = encoder.finish().map_err(internal)?;
        let description = text(summary);
        self.0.transaction(|db|{
            let old:Option<(u64,String,bool)>=db.query_row("SELECT revision,updated_at,finalized FROM training_attempts WHERE id=?1",
                [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(internal)?;
            if let Some(old)=old.as_ref().filter(|r|r.2){return Ok(old.clone())}
            let(count,bytes):(usize,usize)=db.query_row("SELECT COUNT(*),COALESCE(SUM(length(body)),0) FROM training_attempts WHERE id!=?1",
                [id],|r|Ok((r.get(0)?,r.get(1)?))).map_err(internal)?;
            if count>=MAX_ATTEMPTS||bytes+compressed.len()>MAX_BYTES{return Err(err(507,"history_full"))}
            let time=timestamp(&Value::Null);
            let rev=old.map_or(1,|(v,_,_)|v+1);
            db.execute("INSERT INTO training_attempts VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(id) DO UPDATE SET
                updated_at=excluded.updated_at,revision=excluded.revision,finalized=excluded.finalized,summary=excluded.summary,body=excluded.body",
                params![id,created,time,rev,finalized,description,compressed]).map_err(internal)?;
            Ok((rev,time,finalized))
        })
    }
    fn rows(&self) -> Api<Vec<Value>> {
        let db = self.0.db();
        let mut query = db
            .prepare_cached(&format!(
                "SELECT {COLUMNS} FROM training_attempts ORDER BY created_at DESC,id DESC"
            ))
            .map_err(internal)?;
        let rows = query
            .query_map([], describe)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(rows)
    }
    pub fn list(
        &self,
        q: &HashMap<String, String>,
        mut active: HashMap<String, Value>,
    ) -> Api<Value> {
        let page = || bad("invalid_history_page");
        let get = |key: &str| {
            q.get(key)
                .map(String::as_str)
                .filter(|v| !v.is_empty())
                .unwrap_or("all")
        };
        let mode = get("mode");
        let outcome = get("outcome");
        let text = q.get("query").map_or("", String::as_str);
        if text.encode_utf16().count() > 80
            || !matches!(mode, "all" | "manual" | "baseline" | "mixed")
            || !matches!(
                outcome,
                "all" | "completed" | "failed" | "interrupted" | "paused" | "cancelled"
            )
        {
            return Err(bad("invalid_history_filter"));
        }
        let text = text.trim().to_lowercase();
        let limit = q
            .get("limit")
            .map_or(Ok(20), |v| v.parse::<usize>())
            .map_err(|_| page())?;
        if !(1..=50).contains(&limit) || q.get("before").is_some_and(|v| !uuid(v)) {
            return Err(page());
        }
        let rows = self.rows()?;
        let start = if let Some(id) = q.get("before") {
            rows.iter()
                .position(|r| r["id"] == *id)
                .ok_or_else(|| conflict("history_cursor_changed"))?
                + 1
        } else {
            0
        };
        let matches = |row: &Value| {
            (mode == "all" || row["mode"] == mode)
                && (outcome == "all" || row["outcome"] == outcome)
                && (text.is_empty() || s(&row["courseName"]).to_lowercase().contains(&text))
        };
        let mut count = rows.len();
        let mut total = 0;
        let mut items = vec![];
        let mut more = false;
        for (i, mut row) in rows.into_iter().enumerate() {
            let live = active.remove(s(&row["id"]));
            if !matches(&row) {
                continue;
            }
            total += 1;
            if i < start {
                continue;
            }
            if items.len() == limit {
                more = true;
                continue;
            }
            if let Some(extra) = live {
                extend(&mut row, extra)
            } else {
                row = persisted(row)
            }
            items.push(row);
        }
        let next = if more {
            items.last().map(|r| r["id"].clone())
        } else {
            None
        };
        count += active.len();
        for row in active.into_values().filter(matches) {
            total += 1;
            if start == 0 {
                items.insert(0, row)
            }
        }
        Ok(json!({"attempts":items,"next":next,"total":total,"totalAll":count}))
    }
    pub fn leaderboard(&self, q: &HashMap<String, String>) -> Api<Value> {
        leaderboard::rank(&self.rows()?, q, |id| {
            let (_, saved) = self.get(id)?;
            let config = &saved["runtime"]["config"];
            Ok(
                json!({"drone":config["drone"],"timeLimitSeconds":config["timeLimitSeconds"],"difficulty":config["difficulty"],"scoring":config["scoring"]}),
            )
        })
    }
    pub fn remove(&self, id: &str, revision: u64) -> Api<Value> {
        if revision == 0 {
            return Err(bad("invalid_history_delete"));
        }
        self.0.transaction(|db| {
            let old: Option<u64> = db
                .query_row(
                    "SELECT revision FROM training_attempts WHERE id=?1",
                    [id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(internal)?;
            if old.is_some_and(|v| v != revision) {
                return Err(changed());
            }
            db.execute("DELETE FROM training_attempts WHERE id=?1", [id])
                .map_err(internal)?;
            Ok(json!({"deleted":true}))
        })
    }
    pub fn batch(&self, input: &Value, export: bool, active: &HashSet<String>) -> Api {
        let invalid = || bad("invalid_history_batch");
        let records = array(&input["records"]);
        if !input.as_object().is_some_and(|v| v.len() == 1) || !(1..=50).contains(&records.len()) {
            return Err(invalid());
        }
        let mut ids = HashSet::new();
        for r in records {
            let id = s(&r["id"]);
            if !r.as_object().is_some_and(|v| v.len() == 2)
                || !uuid(id)
                || !ids.insert(id)
                || !(1..=SAFE).contains(&u(&r["revision"]))
            {
                return Err(invalid());
            }
        }
        if ids.iter().any(|id| active.contains(*id)) {
            return Err(conflict("attempt_in_use"));
        }
        let verify = |db: &Connection| -> Api<()> {
            let mut stmt = db
                .prepare_cached("SELECT revision FROM training_attempts WHERE id=?1")
                .map_err(internal)?;
            for r in records {
                let rev: u64 = stmt
                    .query_row([s(&r["id"])], |r| r.get(0))
                    .optional()
                    .map_err(internal)?
                    .ok_or_else(missing_attempt)?;
                if rev != r["revision"] {
                    return Err(changed());
                }
            }
            Ok(())
        };
        if !export {
            return self.0.transaction(|db| {
                verify(db)?;
                let mut deleted = vec![];
                for row in records {
                    let id = s(&row["id"]);
                    db.execute("DELETE FROM training_attempts WHERE id=?1", [id])
                        .map_err(internal)?;
                    deleted.push(id)
                }
                Ok(ok(&json!({"deleted":deleted})))
            });
        }
        self.0.snapshot(|db|{
            verify(db)?;
            let mut bytes=encode(&json!({"format":"3dbox-drone-history-bundle-v1","exportedAt":timestamp(&Value::Null)}));
            bytes.pop();bytes.extend_from_slice(b",\"reports\":[");
            let mut size=0;
            for (i,r)in records.iter().enumerate(){
                let(row,blob)=load(db,s(&r["id"]))?;
                let item=encode(&report(row,inflate(blob)?)?);
                size+=item.len();if size>32<<20{return Err(err(413,"history_export_too_large"))}
                if i>0{bytes.push(b',')}
                bytes.extend_from_slice(&item)
            }
            bytes.extend_from_slice(b"]}");Ok(json_bytes(200,bytes))
        })
    }
}
