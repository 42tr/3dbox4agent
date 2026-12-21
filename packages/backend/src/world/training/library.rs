//! Versioned course library. Compile outside the write transaction and
//! recheck the revision and request receipt inside it.
use super::super::storage::{data, text, timestamp, Store};
use super::{course::Course, request_key, SAFE};
use crate::{common::*, scene::document::course_id};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;

const SCHEMA:&str="CREATE TABLE IF NOT EXISTS courses(id TEXT PRIMARY KEY,name TEXT NOT NULL,revision INTEGER NOT NULL,updated_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS course_versions(course_id TEXT NOT NULL,version INTEGER NOT NULL,draft TEXT NOT NULL,course TEXT NOT NULL,hash TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(course_id,version),FOREIGN KEY(course_id) REFERENCES courses(id) ON DELETE CASCADE);
 CREATE TABLE IF NOT EXISTS course_requests(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,response TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS deleted_courses(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,versions INTEGER NOT NULL,deleted_at TEXT NOT NULL);";
pub struct Library(Store);
fn changed() -> ApiError {
    err(412, "course_revision_conflict")
}
fn absent() -> ApiError {
    err(404, "course_not_found")
}
fn revision(db: &Connection, id: &str) -> Api<Option<u64>> {
    db.query_row("SELECT revision FROM courses WHERE id=?1", [id], |r| {
        r.get(0)
    })
    .optional()
    .map_err(internal)
}
fn check(db: &Connection, id: &str) -> Api<()> {
    if db
        .prepare_cached("SELECT 1 FROM deleted_courses WHERE id=?1")
        .map_err(internal)?
        .exists([id])
        .map_err(internal)?
    {
        return Err(err(410, "course_deleted"));
    }
    Ok(())
}
fn counts(db: &Connection) -> Api<(u64, u64)> {
    db.query_row(
        "SELECT (SELECT COUNT(*) FROM courses),(SELECT COUNT(*) FROM course_versions)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .map_err(internal)
}
impl Library {
    pub fn new(dir: &Path) -> anyhow::Result<Self> {
        Ok(Self(Store::open(dir, "courses.sqlite3", SCHEMA)?))
    }
    pub fn usage(&self) -> Api<Value> {
        let (courses, versions) = counts(&self.0.db())?;
        Ok(
            json!({"courses":courses,"versions":versions,"maxCourses":64,"maxVersions":512,"diskBytes":self.0.bytes()}),
        )
    }
    pub fn list(&self) -> Api<Value> {
        let db = self.0.db();
        let mut stmt=db.prepare_cached("SELECT c.id,c.name,c.revision,c.updated_at,v.hash FROM courses c JOIN course_versions v ON v.course_id=c.id AND v.version=c.revision ORDER BY c.updated_at DESC,c.id").map_err(internal)?;
        let courses=stmt.query_map([],|r|{
            let rev:u64=r.get(2)?;
            Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"revision":rev,"versionCount":rev,
                "updatedAt":r.get::<_,String>(3)?,"courseHash":r.get::<_,String>(4)?}))
        }).map_err(internal)?.collect::<Result<Vec<_>,_>>().map_err(internal)?;
        Ok(json!({"courses":courses}))
    }
    pub fn versions(&self, id: &str) -> Api<Value> {
        let db = self.0.db();
        check(&db, id)?;
        let rev = revision(&db, id)?.ok_or_else(absent)?;
        let mut stmt=db.prepare_cached("SELECT version,hash,created_at,json_extract(course,'$.name') FROM course_versions WHERE course_id=?1 ORDER BY version DESC").map_err(internal)?;
        let list = stmt
            .query_map([id], |r| {
                Ok(
                    json!({"version":r.get::<_,u64>(0)?,"name":r.get::<_,String>(3)?,
            "courseHash":r.get::<_,String>(1)?,"createdAt":r.get::<_,String>(2)?}),
                )
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(json!({"id":id,"revision":rev,"versions":list}))
    }
    pub fn get(&self, id: &str, version: Option<u64>) -> Api<Value> {
        let db = self.0.db();
        check(&db, id)?;
        let rev = revision(&db, id)?.ok_or_else(absent)?;
        let version = version.unwrap_or(rev);
        let(draft,course,hash,time):(String,String,String,String)=db.query_row(
            "SELECT draft,course,hash,created_at FROM course_versions WHERE course_id=?1 AND version=?2",params![id,version],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional().map_err(internal)?.ok_or_else(||err(404,"course_version_not_found"))?;
        drop(db);
        Ok(
            json!({"id":id,"version":version,"revision":rev,"courseHash":hash,"createdAt":time,"draft":data(&draft)?,"course":data(&course)?}),
        )
    }
    pub fn remove(&self, id: &str, input: &Value) -> Api<Value> {
        let expected = u(&input["expectedRevision"]);
        if !course_id(id) || !(1..=SAFE).contains(&expected) {
            return Err(bad("invalid_course_delete"));
        }
        self.0.transaction(|db| {
            let count = if let Some(rev) = revision(db, id)? {
                if rev != expected {
                    return Err(changed());
                }
                let count: u64 = db
                    .query_row(
                        "SELECT COUNT(*) FROM course_versions WHERE course_id=?1",
                        [id],
                        |r| r.get(0),
                    )
                    .map_err(internal)?;
                db.execute(
                    "INSERT INTO deleted_courses VALUES(?1,?2,?3,?4)",
                    params![id, rev, count, timestamp(&Value::Null)],
                )
                .map_err(internal)?;
                db.execute("DELETE FROM courses WHERE id=?1", [id])
                    .map_err(internal)?;
                db.execute(
                    "DELETE FROM course_requests WHERE json_extract(response,'$.id')=?1",
                    [id],
                )
                .map_err(internal)?;
                count
            } else {
                let (rev, count): (u64, u64) = db
                    .query_row(
                        "SELECT revision,versions FROM deleted_courses WHERE id=?1",
                        [id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()
                    .map_err(internal)?
                    .ok_or_else(absent)?;
                if rev != expected {
                    return Err(changed());
                }
                count
            };
            Ok(json!({"id":id,"deleted":true,"removedVersions":count}))
        })
    }
    pub fn save(&self, id: &str, input: &Value) -> Api<Value> {
        let draft = &input["draft"];
        let request = s(&input["requestId"]);
        if draft["id"] != id {
            return Err(bad("course_id_mismatch"));
        }
        let expected = input["expectedRevision"]
            .as_u64()
            .filter(|&v| v <= SAFE && request_key(request) && course_id(id))
            .ok_or_else(|| bad("invalid_course_save"))?;
        let fingerprint = hash(canonical(&select(input, &["draft", "expectedRevision"])));
        let preflight = |db: &Connection| -> Api<Option<Value>> {
            check(db, id)?;
            let old: Option<(String, String)> = db
                .query_row(
                    "SELECT fingerprint,response FROM course_requests WHERE id=?1",
                    [request],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(internal)?;
            if let Some((old, response)) = old {
                if old != fingerprint {
                    return Err(conflict("request_id_conflict"));
                }
                return Ok(Some(data(&response)?));
            }
            if revision(db, id)?.unwrap_or(0) != expected {
                return Err(changed());
            }
            let (courses, versions) = counts(db)?;
            if expected == 0 && courses >= 64 {
                return Err(conflict("course_limit"));
            }
            if versions >= 512 {
                return Err(conflict("course_version_limit"));
            }
            Ok(None)
        };
        if let Some(prior) = preflight(&self.0.db())? {
            return Ok(prior);
        }
        let version = expected + 1;
        let course = Course::compile(draft, version)?;
        let now = timestamp(&Value::Null);
        let response = json!({"id":id,"version":version,"revision":version,"courseHash":course.digest,"createdAt":now,
            "draft":draft,"course":course.raw});
        let draft_text = text(draft);
        let course_text = text(&course.raw);
        let response_text = text(&response);
        self.0.transaction(|db|{
            if let Some(prior)=preflight(db)?{return Ok(prior)}
            db.execute("INSERT INTO courses VALUES(?1,?2,?3,?4) ON CONFLICT(id) DO UPDATE SET name=excluded.name,revision=excluded.revision,updated_at=excluded.updated_at",
                params![id,s(&course.raw["name"]),version,now]).map_err(internal)?;
            db.execute("INSERT INTO course_versions VALUES(?1,?2,?3,?4,?5,?6)",params![id,version,draft_text,course_text,course.digest,now]).map_err(internal)?;
            db.execute("INSERT INTO course_requests VALUES(?1,?2,?3)",params![request,fingerprint,response_text]).map_err(internal)?;
            db.execute("DELETE FROM course_requests WHERE rowid NOT IN (SELECT rowid FROM course_requests ORDER BY rowid DESC LIMIT 2048)",[]).map_err(internal)?;
            Ok(response)
        })
    }
}
