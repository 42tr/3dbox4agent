//! Immutable content-addressed experiment reports. Preserve imported bytes and
//! the version-1 SQLite schema so existing catalogs work without re-import.
use super::{
    session::{Role, Session},
    World,
};
use crate::common::*;
use axum::{
    body::{Body, Bytes},
    http::{header, HeaderMap, Method, Uri},
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior};
use serde::{
    de::{Error as _, MapAccess, SeqAccess, Visitor},
    Deserialize, Deserializer,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fmt,
    io::ErrorKind,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

const CHUNK: usize = 1 << 20;
const MAX: usize = 50 << 20;
const APP_ID: u32 = 0x33444258;
fn failed() -> ApiError {
    err(500, "catalog_operation_failed")
}
fn db_error(error: rusqlite::Error) -> ApiError {
    tracing::error!(%error,"catalog operation failed");
    failed()
}
fn valid(v: &str, len: usize) -> bool {
    v.encode_utf16().count() <= len && !v.chars().any(|c| c < ' ')
}
fn info(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({"id":row.get::<_,String>(0)?,"format":row.get::<_,String>(1)?,"scene":row.get::<_,Option<String>>(2)?,"label":row.get::<_,String>(3)?,"created_at":row.get::<_,String>(4)?,"size":row.get::<_,i64>(5)?}),
    )
}
// Scan the report once without retaining its frame tree. Duplicate keys at
// any level are rejected, including in otherwise unused imported metadata.
#[derive(Default)]
struct Fields {
    value: Option<String>,
    id: Option<String>,
    format: Option<String>,
    scene: Option<String>,
    config: Option<String>,
}
impl<'de> Deserialize<'de> for Fields {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        struct Scan;
        impl<'de> Visitor<'de> for Scan {
            type Value = Fields;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a report")
            }
            fn visit_bool<E>(self, _: bool) -> Result<Fields, E> {
                Ok(Fields::default())
            }
            fn visit_i64<E>(self, _: i64) -> Result<Fields, E> {
                Ok(Fields::default())
            }
            fn visit_u64<E>(self, _: u64) -> Result<Fields, E> {
                Ok(Fields::default())
            }
            fn visit_f64<E>(self, _: f64) -> Result<Fields, E> {
                Ok(Fields::default())
            }
            fn visit_unit<E>(self) -> Result<Fields, E> {
                Ok(Fields::default())
            }
            fn visit_str<E>(self, v: &str) -> Result<Fields, E> {
                Ok(Fields {
                    value: (v.len() <= 400).then(|| v.to_owned()),
                    ..Default::default()
                })
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Fields, A::Error> {
                while seq.next_element::<Fields>()?.is_some() {}
                Ok(Fields::default())
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Fields, A::Error> {
                let mut out = Fields::default();
                let mut keys = HashSet::new();
                let mut scene_id = None;
                while let Some(k) = map.next_key::<String>()? {
                    if keys.contains(&k) {
                        return Err(A::Error::custom("duplicate key"));
                    }
                    let v = map.next_value::<Fields>()?;
                    match k.as_str() {
                        "id" => out.id = v.value,
                        "format" => out.format = v.value,
                        "scene" => out.scene = v.value.or(v.id),
                        "sceneId" => scene_id = v.value.or(v.id),
                        "config" => out.config = v.scene,
                        _ => (),
                    }
                    keys.insert(k);
                }
                out.scene = scene_id.filter(|s| !s.is_empty()).or(out.scene);
                Ok(out)
            }
        }
        de.deserialize_any(Scan)
    }
}
fn inspect(raw: &[u8]) -> Api<(String, Option<String>)> {
    let invalid = || bad("invalid_catalog_report");
    let f: Fields = serde_json::from_slice(raw).map_err(|_| invalid())?;
    let format = f
        .format
        .filter(|v| v.strip_prefix("3dbox-").is_some_and(|s| token_id(s, 100)))
        .ok_or_else(invalid)?;
    let scene = f.config.or(f.scene).filter(|s| s.chars().count() <= 100);
    Ok((format, scene))
}
pub struct Catalog {
    path: PathBuf,
    connection: Mutex<Option<Connection>>,
    slots: Arc<Semaphore>,
    downloads: Arc<Semaphore>,
}
impl Catalog {
    pub fn new() -> Self {
        let base = data_path("BOX_DATA_DIR", ".3dbox");
        let path = data_path("BOX_CATALOG_PATH", base.join("experiment-catalog.sqlite3"));
        Self {
            path,
            connection: Mutex::new(None),
            slots: Arc::new(Semaphore::new(2)),
            downloads: Arc::new(Semaphore::new(4)),
        }
    }
    fn database<T>(&self, write: bool, run: impl FnOnce(&mut Connection) -> Api<T>) -> Api<T> {
        let mut guard = self.connection.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            let mut created = false;
            if write {
                if let Some(dir) = self.path.parent() {
                    private_dir(dir).map_err(internal)?
                }
                match create_file(&self.path) {
                    Ok(_) => created = true,
                    Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
                    Err(e) => return Err(internal(e)),
                }
            }
            let mut conn = Connection::open_with_flags(
                database_path(&self.path).map_err(internal)?,
                OpenFlags::SQLITE_OPEN_READ_WRITE
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX
                    | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )
            .map_err(db_error)?;
            conn.busy_timeout(Duration::from_secs(10))
                .map_err(db_error)?;
            if created {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(db_error)?;
                tx.pragma_update(None, "application_id", APP_ID)
                    .map_err(db_error)?;
                tx.execute_batch("PRAGMA user_version=1;
                    CREATE TABLE reports (id TEXT PRIMARY KEY,format TEXT NOT NULL,scene TEXT,label TEXT NOT NULL,created_at TEXT NOT NULL,size INTEGER NOT NULL,payload BLOB NOT NULL);
                    CREATE INDEX reports_search ON reports(format,scene,created_at);").map_err(db_error)?;
                tx.commit().map_err(db_error)?;
            }
            let app: u32 = conn
                .pragma_query_value(None, "application_id", |r| r.get(0))
                .map_err(db_error)?;
            let version: u32 = conn
                .pragma_query_value(None, "user_version", |r| r.get(0))
                .map_err(db_error)?;
            if app != APP_ID || version != 1 {
                return Err(failed());
            }
            *guard = Some(conn);
        }
        run(guard.as_mut().unwrap())
    }
    fn add(&self, label: &str, chunks: &[Bytes], format: &str, scene: Option<&str>) -> Api<Value> {
        let size = chunks.iter().map(Bytes::len).sum::<usize>();
        if size > MAX {
            return Err(err(413, "catalog_report_too_large"));
        }
        let mut digest = Sha256::new();
        for chunk in chunks {
            digest.update(chunk);
        }
        let id = hex(&digest.finalize());
        self.database(true, |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
            let inserted = tx.execute(
                "INSERT OR IGNORE INTO reports VALUES(?1,?2,?3,?4,strftime('%Y-%m-%dT%H:%M:%S+00:00','now'),?5,zeroblob(?5))",
                params![id, format, scene, label, size],
            ).map_err(db_error)? > 0;
            let (report, row) = tx.query_row(
                "SELECT id,format,scene,label,created_at,size,rowid FROM reports WHERE id=?1 AND size=?2",
                params![id,size], |r| Ok((info(r)?,r.get::<_,i64>(6)?)),
            ).map_err(db_error)?;
            // The snapshot holds shared frame handles. Binding one large SQL
            // parameter would copy them all into a contiguous allocation twice.
            let mut blob = tx.blob_open("main", "reports", "payload", row, !inserted).map_err(db_error)?;
            if blob.len() != size { return Err(failed()); }
            let mut offset = 0;
            if inserted {
                for chunk in chunks {
                    blob.write_at(chunk, offset).map_err(db_error)?;
                    offset += chunk.len();
                }
            } else {
                // Idempotent imports must still reject a damaged existing row.
                let mut buffer = vec![0; size.min(CHUNK)];
                for part in chunks.iter().flat_map(|b| b.chunks(CHUNK)) {
                    let slice = &mut buffer[..part.len()];
                    blob.read_at_exact(slice, offset).map_err(db_error)?;
                    if slice != part { return Err(failed()); }
                    offset += part.len();
                }
            }
            blob.close().map_err(db_error)?;
            tx.commit().map_err(db_error)?;
            Ok(json!({"inserted":inserted,"report":report}))
        })
    }

    fn get(self: Arc<Self>, id: &str, pool: Pool, slot: OwnedSemaphorePermit) -> Api {
        if !hex_id(id) {
            return Err(bad("invalid_catalog_id"));
        }
        let missing = || err(404, "catalog_not_found");
        if !self.path.is_file() {
            return Err(missing());
        }
        self.database(false, |conn| {
            let (row, len): (i64, usize) = conn.query_row(
                "SELECT rowid,size FROM reports WHERE id=?1", [id], |r| Ok((r.get(0)?,r.get(1)?))
            ).optional().map_err(db_error)?.ok_or_else(missing)?;
            let blob = conn.blob_open("main","reports","payload",row,true).map_err(db_error)?;
            if !(1..=MAX).contains(&len) || blob.len() != len { return Err(failed()); }

            // Verify the whole content address before returning headers. For
            // large reports retain the first chunk and a small digest per
            // following chunk, never a DB lock across a network wait.
            let mut first = vec![0; len.min(CHUNK)];
            blob.read_at_exact(&mut first,0).map_err(db_error)?;
            let mut digest = Sha256::new();
            digest.update(&first);
            let mut checks = Vec::new();
            let mut buffer = vec![0; (len-first.len()).min(CHUNK)];
            for offset in (CHUNK..len).step_by(CHUNK) {
                let data = &mut buffer[..(len-offset).min(CHUNK)];
                blob.read_at_exact(data,offset).map_err(db_error)?;
                digest.update(&*data);
                checks.push((offset,hash(data)));
            }
            if hex(&digest.finalize()) != id { return Err(failed()); }
            let catalog = self.clone();
            let stream = async_stream::stream! {
                let _slot = slot;
                yield Ok::<Bytes,std::io::Error>(Bytes::from(first));
                for (offset, checksum) in checks {
                    let catalog = catalog.clone();
                    let result = pool.run(move || catalog.database(false, |conn| {
                        let blob = conn.blob_open("main","reports","payload",row,true).map_err(db_error)?;
                        let mut chunk = vec![0; (len-offset).min(CHUNK)];
                        blob.read_at_exact(&mut chunk,offset).map_err(db_error)?;
                        if hash(&chunk) != checksum { return Err(failed()); }
                        Ok(Bytes::from(chunk))
                    })).await;
                    match result {
                        Ok(chunk) => yield Ok(chunk),
                        Err(_) => {
                            yield Err(std::io::Error::other("catalog read failed"));
                            break;
                        }
                    }
                }
            };
            let mut response = json_bytes(200, Body::from_stream(stream));
            response.headers_mut().insert(header::CONTENT_LENGTH,len.into());
            Ok(response)
        })
    }
    fn list(&self, q: &HashMap<String, String>) -> Api {
        static DATE: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\+00:00$")
                .unwrap()
        });
        let invalid = || bad("invalid_catalog_filter");
        let limit = q
            .get("limit")
            .map_or(Some(50), |s| s.parse::<usize>().ok())
            .filter(|n| (1..=500).contains(n))
            .ok_or_else(invalid)?;
        let (time, id) = (q.get("beforeCreatedAt"), q.get("beforeId"));
        if time.is_some() != id.is_some()
            || time.is_some_and(|v| !DATE.is_match(v))
            || id.is_some_and(|v| !hex_id(v))
            || [("label", 200), ("scene", 100), ("format", 100)]
                .iter()
                .any(|&(k, n)| q.get(k).is_some_and(|v| !valid(v, n)))
        {
            return Err(invalid());
        }
        if !self.path.is_file() {
            return Ok(ok(&json!({"reports":[],"nextCursor":null})));
        }
        let mut reports=self.database(false,|conn|{
            let mut sql=conn.prepare_cached("SELECT id,format,scene,label,created_at,size FROM reports
                WHERE (?1 IS NULL OR format=?1) AND (?2 IS NULL OR scene=?2) AND (?3 IS NULL OR instr(label,?3)>0)
                AND (?4 IS NULL OR created_at<?4 OR (created_at=?4 AND id<?5))
                ORDER BY created_at DESC,id DESC LIMIT ?6").map_err(db_error)?;
            let rows=sql.query_map(params![q.get("format"),q.get("scene"),q.get("label"),time,id,limit+1],info).map_err(db_error)?;
            rows.collect::<Result<Vec<_>,_>>().map_err(db_error)
        })?;
        let next = (reports.len() > limit).then(
            || json!({"id":reports[limit-1]["id"],"createdAt":reports[limit-1]["created_at"]}),
        );
        reports.truncate(limit);
        Ok(ok(&json!({"reports":reports,"nextCursor":next})))
    }
}
fn admin(session: &mut Session, digest: &str) -> Api<()> {
    if session.credentials.get(digest).ok_or_else(auth_error)? != &Role::Admin {
        return Err(forbidden());
    }
    session.last_activity = Instant::now();
    Ok(())
}
pub async fn handle(
    world: &World,
    id: &str,
    method: Method,
    uri: &Uri,
    headers: &HeaderMap,
    body: Body,
) -> Api {
    let catalog = world.0.catalog.clone();
    let digest = hash(bearer(headers).ok_or_else(auth_error)?);
    let key = digest.clone();
    world.access(id, move |s| admin(s, &key)).await?;
    let q = query(uri);
    let parts: Vec<_> = uri.path().split('/').skip(4).collect();
    let download = method == Method::GET && parts.len() == 1;
    let slots = if download {
        &catalog.downloads
    } else {
        &catalog.slots
    };
    let slot = slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| err(429, "catalog_busy"))?;
    match (method.as_str(), parts.as_slice()) {
        ("GET", []) => world.0.archives.run(move || catalog.list(&q)).await,
        ("GET", [key]) => {
            let key = key.to_string();
            let pool = world.0.archives.clone();
            world
                .0
                .archives
                .run(move || catalog.get(&key, pool, slot))
                .await
        }
        ("POST", ["import"]) => {
            let label = q.get("label").cloned().unwrap_or_default();
            if !valid(&label, 200) {
                return Err(bad("invalid_catalog_label"));
            }
            if headers
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.split(';').next())
                .is_none_or(|v| !v.trim().eq_ignore_ascii_case("application/json"))
            {
                return Err(err(415, "catalog_json_required"));
            }
            let raw = read(body, MAX)
                .await
                .map_err(|_| err(413, "catalog_report_too_large"))?;
            world.access(id, move |s| admin(s, &digest)).await?;
            world
                .0
                .archives
                .run(move || {
                    let _slot = slot;
                    let (format, scene) = inspect(&raw)?;
                    Ok(ok(&catalog.add(
                        &label,
                        &[raw],
                        &format,
                        scene.as_deref(),
                    )?))
                })
                .await
        }
        ("POST", []) => {
            let data = parse(&read(body, 16384).await?)?;
            let label = data["label"]
                .as_str()
                .filter(|s| valid(s, 200))
                .ok_or_else(|| bad("invalid_catalog_label"))?
                .to_string();
            let (raw, meta) = world
                .access(id, move |s| {
                    admin(s, &digest)?;
                    if let Some(error) = s.failure {
                        return Err(err(503, error));
                    }
                    s.archive()
                })
                .await?;
            world
                .0
                .archives
                .run(move || {
                    let _slot = slot;
                    let mut out =
                        catalog.add(&label, &raw, s(&meta["format"]), meta["scene"].as_str())?;
                    extend(&mut out, select(&meta, &["revision", "coverage"]));
                    Ok(ok(&out))
                })
                .await
        }
        _ => Err(missing()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn downloads_are_bounded_and_do_not_lock_out_other_reports() {
        let dir = tempfile::tempdir().unwrap();
        let catalog = Arc::new(Catalog {
            path: dir.path().join("catalog.sqlite3"),
            ..Catalog::new()
        });
        let parts = [
            Bytes::from_static(br#"{"format":"3dbox-v1","payload":""#),
            Bytes::from(vec![b'x'; CHUNK * 2 + 42]),
            Bytes::from_static(br#""}"#),
        ];
        let data = parts.concat();
        let id = hash(&data);
        for inserted in [true, false] {
            let result = catalog.add("test", &parts, "3dbox-v1", None).unwrap();
            assert_eq!(result["inserted"], inserted);
            assert_eq!(result["report"]["id"], id);
        }
        let read = || {
            let slot = catalog.downloads.clone().try_acquire_owned().unwrap();
            catalog.clone().get(&id, Pool::new(1), slot)
        };
        let reply = read().unwrap();
        assert_eq!(
            reply.headers()[header::CONTENT_LENGTH],
            data.len().to_string()
        );
        assert_eq!(catalog.downloads.available_permits(), 3);
        // A download that has not even polled the body must not block a writer.
        catalog
            .add("other", &[Bytes::from_static(b"{}")], "3dbox-v1", None)
            .unwrap();
        assert_eq!(
            axum::body::to_bytes(reply.into_body(), MAX).await.unwrap(),
            data
        );
        let cancelled = read().unwrap();
        drop(cancelled);
        assert_eq!(catalog.downloads.available_permits(), 4);
        let interrupted = read().unwrap();
        catalog
            .database(true, |conn| {
                conn.execute(
                    "UPDATE reports SET payload=zeroblob(size) WHERE id=?1",
                    [&id],
                )
                .unwrap();
                Ok(())
            })
            .unwrap();
        assert!(axum::body::to_bytes(interrupted.into_body(), MAX)
            .await
            .is_err());
        assert!(read().is_err());
        assert!(catalog.add("test", &parts, "3dbox-v1", None).is_err());
        assert_eq!(catalog.downloads.available_permits(), 4);
    }

    #[test]
    fn raw_import_checks_nested_keys() {
        assert!(inspect(br#"{"format":"3dbox-v1","frames":[{"id":1,"id":2}]}"#).is_err());
        assert_eq!(
            inspect(br#"{"format":"3dbox-v2","config":{"scene":{"id":"demo"}}}"#).unwrap(),
            ("3dbox-v2".into(), Some("demo".into()))
        );
    }
}
