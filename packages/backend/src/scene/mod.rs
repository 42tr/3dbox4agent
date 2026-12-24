//! Authenticated scene repository. SQLite metadata uses WAL with an optimistic
//! revision check. Expensive GLB inspection, compilation and ZIP construction
//! run outside the database lock and outside the async network threads.
mod assets;
mod compiler;
pub(crate) mod document;
mod glb;

use crate::common::*;
use axum::{
    body::{Body, Bytes},
    extract::{Request, State},
    http::{header, HeaderMap, Method, Uri},
    middleware, Router,
};
use document::{invalid, COMPILER, V1, V2};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::sync::Semaphore;

const MAX_DOC: usize = 2 << 20;
fn timestamp() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn db_error(e: rusqlite::Error) -> ApiError {
    tracing::error!(error=%e,"scene store failed");
    err(500, "请求处理失败")
}
fn saved(text: String) -> Api<Value> {
    serde_json::from_str(&text).map_err(internal)
}
fn tagged(status: u16, payload: Value, tag: impl std::fmt::Display) -> Api {
    let mut out = response(status, &payload);
    out.headers_mut().insert(
        header::ETAG,
        format!("\"{tag}\"").parse().map_err(internal)?,
    );
    Ok(out)
}
fn select_rows(
    db: &Connection,
    sql: &str,
    p: impl rusqlite::Params,
    create: impl FnMut(&Row<'_>) -> rusqlite::Result<Value>,
) -> Api<Vec<Value>> {
    let mut stmt = db.prepare_cached(sql).map_err(db_error)?;
    let rows = stmt.query_map(p, create).map_err(db_error)?;
    rows.collect::<Result<_, _>>().map_err(db_error)
}
fn asset(row: &Row<'_>) -> rusqlite::Result<Value> {
    let metadata: Value = serde_json::from_str(&row.get::<_, String>(2)?)
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    Ok(
        json!({"digest":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,"metadata":metadata,"created_at":row.get::<_,String>(3)?}),
    )
}
pub struct Scene {
    dir: PathBuf,
    db: Mutex<Connection>,
    token: String,
    pool: Pool,
    uploads: Arc<Semaphore>,
    downloads: Arc<Semaphore>,
    exports: Arc<Semaphore>,
    queue: Arc<Semaphore>,
}
impl Scene {
    fn open() -> anyhow::Result<Self> {
        let dir = data_path("BOX_SCENE_DATA_DIR", ".3dbox/scenes");
        private_dir(&dir.join("blobs"))?;
        let path = database_path(&dir.join("scenes.sqlite3"))?;
        let db = Connection::open(path)?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
            CREATE TABLE IF NOT EXISTS scenes(id TEXT PRIMARY KEY,name TEXT NOT NULL,revision INTEGER NOT NULL,document TEXT NOT NULL,updated_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS assets(digest TEXT PRIMARY KEY,name TEXT NOT NULL,metadata TEXT NOT NULL,created_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,state TEXT NOT NULL,result TEXT,error TEXT);
            CREATE TABLE IF NOT EXISTS releases(id TEXT PRIMARY KEY,scene_id TEXT NOT NULL,revision INTEGER NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL,FOREIGN KEY(scene_id) REFERENCES scenes(id));
            CREATE TABLE IF NOT EXISTS templates(id TEXT PRIMARY KEY,name TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS release_pins(run_id TEXT PRIMARY KEY,release_id TEXT NOT NULL,created_at TEXT NOT NULL,FOREIGN KEY(release_id) REFERENCES releases(id));
            UPDATE jobs SET state='failed',error='服务重启，请重新上传' WHERE state='processing';")?;
        let token = env_or("BOX_SCENE_TOKEN", &env_or("BOX_RUNNER_OPERATOR_TOKEN", ""));
        Ok(Self {
            dir,
            db: Mutex::new(db),
            token,
            pool: Pool::new(4),
            uploads: Arc::new(Semaphore::new(2)),
            downloads: Arc::new(Semaphore::new(8)),
            exports: Arc::new(Semaphore::new(2)),
            queue: Arc::new(Semaphore::new(32)),
        })
    }
    fn db(&self) -> MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn blob_path(&self, digest: &str) -> PathBuf {
        self.dir.join("blobs").join(format!("{digest}.glb"))
    }
    fn check_assets(&self, d: &Value) -> Api<()> {
        let mut nodes = HashMap::new();
        let db = self.db();
        let mut lookup = db
            .prepare_cached("SELECT metadata FROM assets WHERE digest=?1")
            .map_err(db_error)?;
        for (digest, a) in d["assets"]
            .as_object()
            .ok_or_else(|| invalid("资产引用无效"))?
        {
            let metadata = lookup
                .query_row([digest], |r| r.get::<_, String>(0))
                .optional()
                .map_err(db_error)?
                .ok_or_else(|| invalid(&format!("场景引用的资产尚未上传：{}", s(&a["name"]))))?;
            nodes.insert(digest.as_str(), u(&saved(metadata)?["nodes"]));
        }
        for e in array(&d["entities"]) {
            if let Some(v) = e.get("visual") {
                if u(&v["nodeIndex"]) >= nodes.get(s(&e["assetId"])).copied().unwrap_or(0) {
                    return Err(invalid(&format!(
                        "模型节点引用超出资产范围：{}",
                        s(&e["name"])
                    )));
                }
            }
        }
        Ok(())
    }
    fn load(&self, id: &str) -> Api<(u64, Value)> {
        let (revision, raw) = self
            .db()
            .query_row(
                "SELECT revision,document FROM scenes WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(db_error)?
            .ok_or_else(|| err(404, "场景不存在"))?;
        Ok((revision, saved(raw)?))
    }
    fn template(&self, id: &str, export: bool) -> Api {
        let (raw, created_at): (String, String) = self
            .db()
            .query_row(
                "SELECT body,created_at FROM templates WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(db_error)?
            .ok_or_else(|| err(404, "对象模板不存在"))?;
        let template = saved(raw)?;
        if export {
            return self.bundle(&template, true);
        }
        tagged(
            200,
            json!({"id":id,"template":template,"createdAt":created_at}),
            id,
        )
    }
    fn release(&self, id: &str, scene: Option<&str>) -> Api<Value> {
        let raw = self
            .db()
            .query_row(
                "SELECT body FROM releases WHERE id=?1 AND (?2 IS NULL OR scene_id=?2)",
                params![id, scene],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)?
            .ok_or_else(|| {
                err(
                    404,
                    if scene.is_some() {
                        "场景版本不存在"
                    } else {
                        "场景发布版本不存在"
                    },
                )
            })?;
        saved(raw)
    }
    fn pins(&self, method: &Method, id: &str, run: Option<&str>) -> Api {
        let db = self.db();
        if !db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM releases WHERE id=?1)",
                [id],
                |r| r.get::<_, bool>(0),
            )
            .map_err(db_error)?
        {
            return Err(err(404, "场景发布版本不存在"));
        }
        if method == Method::GET && run.is_none() {
            let pins = select_rows(
                &db,
                "SELECT run_id,created_at FROM release_pins WHERE release_id=?1",
                [id],
                |r| Ok(json!({"run_id":r.get::<_,String>(0)?,"created_at":r.get::<_,String>(1)?})),
            )?;
            return Ok(ok(&json!({"pins":pins})));
        }
        let run = run
            .filter(|v| uuid(v))
            .ok_or_else(|| invalid("运行引用 ID 无效"))?;
        if method == Method::PUT {
            db.execute(
                "INSERT OR IGNORE INTO release_pins VALUES(?1,?2,?3)",
                params![run, id, timestamp()],
            )
            .map_err(db_error)?;
            let current = db
                .query_row(
                    "SELECT release_id FROM release_pins WHERE run_id=?1",
                    [run],
                    |r| r.get::<_, String>(0),
                )
                .map_err(db_error)?;
            if current != id {
                return Err(conflict("运行已引用另一场景版本"));
            }
            return Ok(ok(&json!({"runId":run,"releaseId":id})));
        }
        if method == Method::DELETE {
            db.execute(
                "DELETE FROM release_pins WHERE run_id=?1 AND release_id=?2",
                [run, id],
            )
            .map_err(db_error)?;
            return Ok(ok(&json!({"ok":true})));
        }
        Err(missing())
    }
    fn handle(&self, method: Method, uri: Uri, h: HeaderMap, body: Bytes) -> Api {
        let path: Vec<_> = uri.path().trim_start_matches('/').split('/').collect();
        let data = || parse(&body);
        match (method.as_str(), path.as_slice()) {
            ("GET", ["v1", "capabilities"]) => Ok(ok(
                &json!({"format":V1,"formats":[V1,V2],"compiler":COMPILER,"project":"default",
                "limits":{"assetBytes":glb::MAX,"documentBytes":MAX_DOC,"obstacles":64,"agents":50,"tasks":100},
                "features":["explicit-agent-spawns","task-flow-v1","object-templates-v1","scene-runtime-v1"],"identityMode":"single-admin"}),
            )),
            ("GET", ["v1", "asset-jobs", id]) => {
                let (state, output, error): (String, Option<String>, Option<String>) = self
                    .db()
                    .query_row(
                        "SELECT state,result,error FROM jobs WHERE id=?1",
                        [*id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()
                    .map_err(db_error)?
                    .ok_or_else(|| err(404, "导入任务不存在"))?;
                let mut out = json!({"id":id,"state":state});
                if let Some(raw) = output {
                    extend(&mut out, saved(raw)?)
                }
                if let Some(message) = error {
                    out["error"] = message.into()
                }
                Ok(ok(&out))
            }
            ("GET", ["v1", "assets"]) => {
                let assets=select_rows(&self.db(),"SELECT digest,name,metadata,created_at FROM assets ORDER BY created_at DESC LIMIT 500",[],asset)?;
                Ok(ok(&json!({"assets":assets})))
            }
            ("GET", ["v1", "assets", id]) => {
                let value = self
                    .db()
                    .query_row(
                        "SELECT digest,name,metadata,created_at FROM assets WHERE digest=?1",
                        [*id],
                        asset,
                    )
                    .optional()
                    .map_err(db_error)?
                    .ok_or_else(|| err(404, "资产不存在"))?;
                Ok(ok(&value))
            }
            ("GET" | "HEAD", ["v1", "blobs", digest]) => self.blob(digest, method == Method::HEAD),
            ("GET", ["v1", "templates"]) => {
                let items=select_rows(&self.db(),"SELECT id,name,created_at,json_array_length(body,'$.entities'),json_array_length(body,'$.tasks') FROM templates ORDER BY created_at DESC,id LIMIT 500",[],
                    |r|Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"createdAt":r.get::<_,String>(2)?,"entityCount":r.get::<_,usize>(3)?,"taskCount":r.get::<_,usize>(4)?})))?;
                Ok(ok(&json!({"templates":items})))
            }
            ("POST", ["v1", "templates"]) => {
                let template = data()?;
                let id = document::template(&template)?;
                self.check_assets(&template)?;
                let raw = String::from_utf8(encode(&template)).unwrap();
                let db = self.db();
                let added = db
                    .execute(
                        "INSERT OR IGNORE INTO templates VALUES(?1,?2,?3,?4)",
                        params![id, s(&template["name"]), raw, timestamp()],
                    )
                    .map_err(db_error)?;
                let created = db
                    .query_row("SELECT created_at FROM templates WHERE id=?1", [&id], |r| {
                        r.get::<_, String>(0)
                    })
                    .map_err(db_error)?;
                drop(db);
                tagged(
                    if added > 0 { 201 } else { 200 },
                    json!({"id":id,"template":template,"createdAt":created}),
                    id,
                )
            }
            ("GET", ["v1", "templates", id]) => self.template(id, false),
            ("GET", ["v1", "templates", id, "export"]) => self.template(id, true),
            ("GET", ["v1", "releases", id, "runtime"]) => {
                Ok(ok(&compiler::runtime(&self.release(id, None)?)?))
            }
            ("POST", ["v1", "releases", id, "evaluation-runtime"]) => {
                let plan: threebox_control_server::evaluation_plan::Preparation =
                    serde_json::from_value(data()?).map_err(|_| invalid("evaluation_plan_invalid"))?;
                let source = self.release(id, Some(&plan.scene_id))?;
                // Verify the stored release before reading the editable document.
                compiler::runtime(&source)?;
                let (doc, changes) = plan.apply(&source["document"])
                    .map_err(|error| invalid(&error.to_string()))?;
                self.check_assets(&doc)?;
                let derived = compiler::compile(&doc, true)?;
                Ok(ok(&json!({"source_id":id, "changes":changes,
                    "runtime":compiler::runtime(&derived)?})))
            }
            (_, ["v1", "releases", id, "pins", rest @ ..]) if rest.len() <= 1 => {
                self.pins(&method, id, rest.first().copied())
            }
            ("GET", ["v1", "scenes"]) => {
                let items=select_rows(&self.db(),"SELECT id,name,revision,updated_at FROM scenes ORDER BY updated_at DESC LIMIT 500",[],
                    |r|Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"revision":r.get::<_,u64>(2)?,"updated_at":r.get::<_,String>(3)?})))?;
                Ok(ok(&json!({"scenes":items})))
            }
            ("POST", ["v1", "scenes"]) => {
                let d = data()?;
                document::validate(&d)?;
                self.check_assets(&d)?;
                let raw = String::from_utf8(encode(&d)).unwrap();
                let n = self
                    .db()
                    .execute(
                        "INSERT OR IGNORE INTO scenes VALUES(?1,?2,1,?3,?4)",
                        params![s(&d["id"]), s(&d["name"]), raw, timestamp()],
                    )
                    .map_err(db_error)?;
                if n == 0 {
                    return Err(conflict("场景 ID 已存在，请打开已有场景或另存副本"));
                }
                tagged(201, json!({"id":d["id"],"revision":1,"document":d}), 1)
            }
            ("GET", ["v1", "scenes", id]) => {
                let (revision, document) = self.load(id)?;
                tagged(
                    200,
                    json!({"id":id,"revision":revision,"document":document}),
                    revision,
                )
            }
            ("PUT", ["v1", "scenes", id, "draft"]) => {
                let revision = self
                    .db()
                    .query_row("SELECT revision FROM scenes WHERE id=?1", [*id], |r| {
                        r.get::<_, u64>(0)
                    })
                    .optional()
                    .map_err(db_error)?
                    .ok_or_else(|| err(404, "场景不存在"))?;
                if h.get(header::IF_MATCH).and_then(|v| v.to_str().ok())
                    != Some(&format!("\"{revision}\""))
                {
                    return Err(err(412, "服务端草稿已变化，请另存副本或重新打开"));
                }
                let d = data()?;
                document::validate(&d)?;
                if d["id"] != *id {
                    return Err(invalid("不能修改工程 ID"));
                }
                self.check_assets(&d)?;
                let raw = String::from_utf8(encode(&d)).unwrap();
                let n=self.db().execute("UPDATE scenes SET name=?1,document=?2,revision=revision+1,updated_at=?3 WHERE id=?4 AND revision=?5",
                    params![s(&d["name"]),raw,timestamp(),id,revision]).map_err(db_error)?;
                if n == 0 {
                    return Err(err(412, "草稿版本冲突"));
                }
                tagged(200, json!({"revision":revision+1}), revision + 1)
            }
            ("POST", ["v1", "scenes", id, "validate"]) => {
                let (revision, d) = self.load(id)?;
                Ok(ok(
                    &json!({"revision":revision,"issues":compiler::compile(&d,false)?}),
                ))
            }
            ("POST", ["v1", "scenes", id, "releases"]) => {
                let (revision, d) = self.load(id)?;
                let changed = || err(412, "草稿版本变化，请先保存再发布");
                if data()?["revision"] != revision {
                    return Err(changed());
                }
                self.check_assets(&d)?;
                let release = compiler::compile(&d, true)?;
                let raw = String::from_utf8(encode(&release)).unwrap();
                let db = self.db();
                if db
                    .query_row("SELECT revision FROM scenes WHERE id=?1", [*id], |r| {
                        r.get::<_, u64>(0)
                    })
                    .map_err(db_error)?
                    != revision
                {
                    return Err(changed());
                }
                db.execute(
                    "INSERT OR IGNORE INTO releases VALUES(?1,?2,?3,?4,?5)",
                    params![s(&release["id"]), id, revision, raw, timestamp()],
                )
                .map_err(db_error)?;
                drop(db);
                Ok(response(
                    201,
                    &json!({"release":release,"revision":revision}),
                ))
            }
            ("GET", ["v1", "scenes", id, "releases"]) => {
                let releases = select_rows(
                    &self.db(),
                    "SELECT id,revision,created_at,json_extract(body,'$.manifest.requiredFeatures') \
                     FROM releases WHERE scene_id=?1 ORDER BY created_at DESC",
                    [*id],
                    |r| {
                        let required = r.get::<_, Option<String>>(3)?
                            .and_then(|text| serde_json::from_str::<Vec<String>>(&text).ok());
                        Ok(json!({"id":r.get::<_,String>(0)?,"revision":r.get::<_,u64>(1)?,
                            "created_at":r.get::<_,String>(2)?,"requiredFeatures":required}))
                    },
                )?;
                Ok(ok(&json!({"releases":releases})))
            }
            ("GET", ["v1", "scenes", id, "releases", release]) => {
                Ok(ok(&self.release(release, Some(id))?))
            }
            ("GET", ["v1", "scenes", id, "export"]) => {
                let q = query(&uri);
                let key = q
                    .get("release")
                    .ok_or_else(|| err(404, "请先保存可运行版本"))?;
                self.bundle(&self.release(key, Some(id))?, false)
            }
            _ => Err(missing()),
        }
    }
}
async fn bounded(body: Body, limit: usize) -> Api<Bytes> {
    tokio::time::timeout(Duration::from_secs(60), read(body, limit))
        .await
        .map_err(|_| err(408, "请求超时"))?
        .map_err(|_| err(413, "文件或请求超过大小上限"))
}
async fn request(State(app): State<Arc<Scene>>, req: Request) -> Api {
    let (parts, body) = req.into_parts();
    if parts.uri.path() == "/health" && parts.method == Method::GET {
        return Ok(ok(
            &json!({"ok":true,"service":"scene","features":["scene-document-v1","glb-upload","scene-bundle-v2","explicit-agent-spawns","task-flow-v1"]}),
        ));
    }
    if app.token.is_empty() || bearer(&parts.headers).is_none_or(|token| !same(token, &app.token)) {
        return Err(err(401, "scene_service_unauthorized"));
    }
    if parts.uri.path() == "/v1/assets" && parts.method == Method::POST {
        return app.upload(&parts.headers, &parts.uri, body).await;
    }
    let permit = app
        .queue
        .clone()
        .try_acquire_owned()
        .map_err(|_| err(429, "scene_busy"))?;
    let limit = if parts.uri.path().ends_with("/releases") {
        4096
    } else {
        MAX_DOC
    };
    let body = bounded(body, limit).await?;
    let pool = app.pool.clone();
    pool.run(move || {
        let _permit = permit;
        app.handle(parts.method, parts.uri, parts.headers, body)
    })
    .await
}
pub async fn start() -> anyhow::Result<()> {
    run(tokio::net::TcpListener::bind(address("SCENE", 8791)?).await?).await
}
pub async fn run(listener: tokio::net::TcpListener) -> anyhow::Result<()> {
    let state = Arc::new(tokio::task::spawn_blocking(Scene::open).await??);
    let app = Router::new()
        .fallback(request)
        .layer(middleware::from_fn(check_origin))
        .with_state(state);
    serve("scene", listener, app).await
}
