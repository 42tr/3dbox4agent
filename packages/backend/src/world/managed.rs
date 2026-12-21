use super::{
    storage::{data, date, text, timestamp, Store},
    World,
};
use crate::common::*;
use axum::{
    body::Body,
    http::{HeaderMap, Method, Uri},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{collections::HashSet, path::PathBuf};

const SCHEMA:&str="CREATE TABLE IF NOT EXISTS managed_runs(
    id TEXT PRIMARY KEY,kind TEXT NOT NULL,status TEXT NOT NULL,updated_at TEXT NOT NULL,body TEXT NOT NULL
);CREATE INDEX IF NOT EXISTS managed_runs_updated ON managed_runs(updated_at DESC,id DESC);";
pub struct Runs {
    pub dir: PathBuf,
    key: String,
    store: Option<Store>,
}
fn live(status: &str) -> bool {
    matches!(
        status,
        "ready" | "running" | "countdown" | "paused" | "active" | "starting"
    )
}
fn unknown() -> ApiError {
    err(404, "managed_run_not_found")
}
fn record(db: &Connection, id: &str) -> Api<Option<Value>> {
    let body: Option<String> = db
        .query_row("SELECT body FROM managed_runs WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .optional()
        .map_err(internal)?;
    body.as_deref().map(data).transpose()
}
fn write(db: &Connection, mut run: Value) -> Api<()> {
    let time = timestamp(&run["updatedAt"]);
    if run["createdAt"].is_null() {
        run["createdAt"] = time.clone().into()
    }
    run["updatedAt"] = time.clone().into();
    db.execute("INSERT INTO managed_runs(id,kind,status,updated_at,body) VALUES(?1,?2,?3,?4,?5)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,body=excluded.body",
        params![s(&run["id"]),s(&run["kind"]),s(&run["status"]),time,text(&run)]).map_err(internal)?;
    Ok(())
}
impl Runs {
    pub fn enabled(&self) -> bool {
        self.store.is_some()
    }
    pub fn new() -> anyhow::Result<Self> {
        let base = data_path("BOX_DATA_DIR", ".3dbox");
        let file = data_path("BOX_CATALOG_PATH", base.join("experiment-catalog.sqlite3"));
        let dir = data_path(
            "BOX_TRAINING_DATA_DIR",
            file.parent().unwrap_or(&base).join("training"),
        );
        let key = env_or("BOX_RUNNER_OPERATOR_TOKEN", "");
        // A bare world instance without an operator has no private endpoints.
        // Avoid maintaining an inaccessible index in that configuration.
        if key.is_empty() {
            return Ok(Self {
                dir,
                key,
                store: None,
            });
        }
        let store = Store::open(&dir, "managed-runs.sqlite3", SCHEMA)?;
        store.transaction(|db|{
            let mut statement=db.prepare("SELECT body FROM managed_runs WHERE status IN ('ready','running','countdown','paused','active','starting')").map_err(internal)?;
            let pending=statement.query_map([],|r|r.get::<_,String>(0)).map_err(internal)?.collect::<Result<Vec<_>,_>>().map_err(internal)?;
            for body in pending{
                let mut r=data(&body)?;
                extend(&mut r,json!({"status":"suspended","reason":"supervisor_restart"}));
                write(db,r)?;
            }
            Ok(())
        }).map_err(|e|anyhow::anyhow!("run index: {}",e.code()))?;
        Ok(Self {
            dir,
            key,
            store: Some(store),
        })
    }
    pub fn authorize(&self, headers: &HeaderMap) -> Api<()> {
        if self.key.is_empty() {
            return Err(err(503, "course_storage_unconfigured"));
        }
        if !bearer(headers).is_some_and(|v| same(v, &self.key)) {
            return Err(err(401, "operator_required"));
        }
        Ok(())
    }
    fn db(&self) -> Api<&Store> {
        self.store
            .as_ref()
            .ok_or_else(|| err(503, "course_storage_unconfigured"))
    }
    pub fn save(&self, patch: Value) -> Api<()> {
        let Some(store) = &self.store else {
            return Ok(());
        };
        store.transaction(|db| {
            let old = record(db, s(&patch["id"]))?;
            if old.is_none() && patch.get("kind").is_none() {
                return Err(unknown());
            }
            let mut r = old.unwrap_or_else(|| json!({}));
            if r["status"] == "cancelled" && patch["status"] == "suspended" {
                return Ok(());
            }
            extend(&mut r, patch);
            write(db, r)
        })
    }
    fn page(&self, uri: &Uri, active: &HashSet<String>) -> Api<Value> {
        let q = query(uri);
        if q.len() != url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()).count()
            || q.keys()
                .any(|k| !matches!(k.as_str(), "kind" | "before" | "limit"))
        {
            return Err(bad("invalid_run_page"));
        }
        let kind = q
            .get("kind")
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("all");
        let limit = q
            .get("limit")
            .map_or(Ok(20), |n| n.parse::<usize>())
            .map_err(|_| bad("invalid_run_page"))?;
        if !matches!(kind, "all" | "world" | "drone-training") || !(1..=50).contains(&limit) {
            return Err(bad("invalid_run_page"));
        }
        let cursor = if let Some(before) = q.get("before") {
            let fail = || bad("invalid_run_cursor");
            if !token_id(before, 256) {
                return Err(fail());
            }
            let cursor =
                parse(&URL_SAFE_NO_PAD.decode(before).map_err(|_| fail())?).map_err(|_| fail())?;
            if !cursor.as_object().is_some_and(|v| v.len() == 2)
                || !uuid(s(&cursor["id"]))
                || !date(s(&cursor["updatedAt"]))
            {
                return Err(fail());
            }
            cursor
        } else {
            Value::Null
        };
        let store = self.db()?;
        let db = store.db();
        let count: i64 = db
            .query_row("SELECT COUNT(*) FROM managed_runs", [], |r| r.get(0))
            .map_err(internal)?;
        let total = if kind == "all" {
            count
        } else {
            db.query_row(
                "SELECT COUNT(*) FROM managed_runs WHERE kind=?1",
                [kind],
                |r| r.get(0),
            )
            .map_err(internal)?
        };
        let mut stmt=db.prepare("SELECT body FROM managed_runs WHERE (?1='all' OR kind=?1) AND (updated_at,id)<(?2,?3)
            ORDER BY updated_at DESC,id DESC LIMIT ?4").map_err(internal)?;
        let rows = stmt
            .query_map(
                params![
                    kind,
                    cursor["updatedAt"].as_str().unwrap_or("~"),
                    s(&cursor["id"]),
                    limit + 1
                ],
                |r| r.get::<_, String>(0),
            )
            .map_err(internal)?;
        let mut runs = Vec::new();
        for row in rows {
            let mut v = data(&row.map_err(internal)?)?;
            v["inUse"] = active.contains(s(&v["id"])).into();
            runs.push(v);
        }
        let next = if runs.len() > limit {
            runs.pop();
            Some(
                URL_SAFE_NO_PAD.encode(encode(&select(runs.last().unwrap(), &["id", "updatedAt"]))),
            )
        } else {
            None
        };
        Ok(
            json!({"runs":runs,"total":total,"next":next,"usage":{"count":count,"diskBytes":store.bytes()}}),
        )
    }
    fn prune(&self, input: &Value, active: &HashSet<String>) -> Api<Value> {
        let rows = array(&input["records"]);
        let fail = || bad("invalid_run_cleanup");
        if !input.as_object().is_some_and(|m| m.len() == 1) || !(1..=50).contains(&rows.len()) {
            return Err(fail());
        }
        let mut seen = HashSet::new();
        for r in rows {
            let id = s(&r["id"]);
            if !r.as_object().is_some_and(|m| m.len() == 2)
                || !uuid(id)
                || !r["updatedAt"].is_string()
                || !seen.insert(id)
            {
                return Err(fail());
            }
        }
        self.db()?.transaction(|db| {
            let mut ids = vec![];
            for r in rows {
                let id = s(&r["id"]);
                let saved = record(db, id)?.ok_or_else(unknown)?;
                if active.contains(id) || live(s(&saved["status"])) {
                    return Err(conflict("managed_run_in_use"));
                }
                if r["updatedAt"] != saved["updatedAt"] {
                    return Err(err(412, "managed_run_changed"));
                }
                ids.push(id);
            }
            for id in &ids {
                db.execute("DELETE FROM managed_runs WHERE id=?1", [id])
                    .map_err(internal)?;
            }
            Ok(json!({"deleted":ids}))
        })
    }
}
impl World {
    fn active_ids(&self) -> HashSet<String> {
        let mut ids = self.0.training.ids();
        ids.extend(self.registry().sessions.keys().cloned());
        ids
    }
    pub(super) async fn managed(
        &self,
        parts: &[&str],
        method: Method,
        uri: Uri,
        headers: &HeaderMap,
        body: Body,
    ) -> Api {
        self.0.runs.authorize(headers)?;
        let world = self.clone();
        let pool = &self.0.archives;
        if parts.is_empty() && method == Method::GET {
            return pool
                .run(move || Ok(ok(&world.0.runs.page(&uri, &world.active_ids())?)))
                .await;
        }
        if parts == ["prune"] && method == Method::POST {
            let input = parse(&read(body, 16384).await?)?;
            return pool
                .run(move || Ok(ok(&world.0.runs.prune(&input, &world.active_ids())?)))
                .await;
        }
        let Some(&id) = parts.first() else {
            return Err(missing());
        };
        if !uuid(id) {
            return Err(bad("invalid_run_id"));
        }
        let key = id.to_owned();
        let run = pool
            .run(move || record(&world.0.runs.db()?.db(), &key)?.ok_or_else(unknown))
            .await?;
        if parts.len() == 1 && method == Method::GET {
            return Ok(ok(&run));
        }
        let [_, "commands", command @ ("pause" | "resume" | "cancel")] = parts else {
            return Err(missing());
        };
        if method != Method::POST {
            return Err(missing());
        }
        let input = parse(&read(body, 8192).await?)?;
        if !input.is_object() {
            return Err(bad("invalid_fields"));
        }
        let request_id = s(&input["requestId"]);
        if input.as_object().unwrap().len() != 1
            || request_id.len() < 16
            || !token_id(request_id, 64)
        {
            return Err(bad("invalid_request_id"));
        }
        if run["kind"] == "drone-training" {
            return self.manage_training(id, command, request_id).await;
        }
        if *command != "cancel" || run["kind"] != "world" {
            return Err(conflict("unsupported_managed_command"));
        }
        let world = self.clone();
        let result = self
            .access(id, move |session| {
                world.0.runs.save(
                    json!({"id":session.id,"status":"cancelled","reason":"operator_cancel"}),
                )?;
                session.close("cancelled");
                Ok(())
            })
            .await;
        if let Err(e) = result {
            if e.0 != 404 {
                return Err(e);
            }
            let world = self.clone();
            let id = id.to_owned();
            pool.run(move || {
                world
                    .0
                    .runs
                    .save(json!({"id":id,"status":"cancelled","reason":"operator_cancel"}))
            })
            .await?;
        }
        Ok(ok(&json!({"status":"cancelled"})))
    }
}
