//! The live snapshot contains registrations and at most 16 pending runs.
//! Finishing a run and removing it from that snapshot are one SQLite commit.
//! History is indexed by id and idempotency key, never loaded into the queue.
use super::*;
use crate::run_store::Store;
use rusqlite::{params, OptionalExtension, Transaction};
use std::borrow::Cow;

const SCHEMA: &str = "
  CREATE TABLE IF NOT EXISTS runner_history (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS runner_history_recent
    ON runner_history(created_at DESC, id DESC);";

fn database_error(error: anyhow::Error) -> ApiError {
    storage_error(std::io::Error::other(error))
}

// A full SQLite commit can wait for a disk flush. Hand off the Tokio worker
// while the operation owns the broker's single write lock. The current-thread
// runtime used in unit tests does not support block_in_place.
fn database_io<T>(operation: impl FnOnce() -> T) -> T {
    if tokio::runtime::Handle::try_current()
        .is_ok_and(|handle| handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
    {
        tokio::task::block_in_place(operation)
    } else {
        operation()
    }
}

fn persist(tx: &Transaction<'_>, next: &mut Database) -> anyhow::Result<()> {
    if next.runs.values().any(|run| run.status.terminal()) {
        let mut insert = tx.prepare_cached(
            "INSERT INTO runner_history(id,request_id,created_at,body) VALUES(?,?,?,?)",
        )?;
        for (id, run) in std::mem::take(&mut next.runs) {
            anyhow::ensure!(run.id == id, "runner state key mismatch");
            if run.status.terminal() {
                insert.execute(params![
                    id.to_string(),
                    run.request_id.to_string(),
                    run.created_at,
                    serde_json::to_string(&run)?
                ])?;
            } else {
                next.runs.insert(id, run);
            }
        }
    }
    tx.execute(
        "INSERT INTO control_meta(key,value) VALUES('runner_state',?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [serde_json::to_string(next)?],
    )?;
    Ok(())
}

impl Storage {
    pub(super) fn open(path: PathBuf) -> anyhow::Result<Self> {
        database_io(|| {
            fs::create_dir_all(&path)?;
            let durable = Store::open(&path)?;
            let legacy = path.join("runner-state.json");
            let mut imported = false;
            let raw = durable.get_meta("runner_state")?;
            let mut db: Database = match &raw {
                Some(raw) => serde_json::from_str(raw).context("decode runner state")?,
                None => match fs::read(&legacy) {
                    Ok(bytes) => {
                        let data =
                            serde_json::from_slice(&bytes).context("decode legacy runner state")?;
                        fs::copy(&legacy, path.join("runner-state.json.migrated"))?;
                        imported = true;
                        data
                    }
                    Err(error) if error.kind() == ErrorKind::NotFound => Database::default(),
                    Err(error) => return Err(error.into()),
                },
            };
            durable.transaction(|tx| {
                tx.execute_batch(SCHEMA)?;
                if raw.is_none() || db.runs.values().any(|run| run.status.terminal()) {
                    persist(tx, &mut db)?;
                }
                Ok(())
            })?;
            if imported {
                fs::remove_file(legacy)?;
            }
            Ok(Self {
                path,
                db,
                last_write: 0,
                durable,
                changed: watch::Sender::new(()),
            })
        })
    }

    pub(super) fn update<T>(&mut self, edit: impl FnOnce(&mut Database) -> Result<T>) -> Result<T> {
        let mut next = self.db.clone();
        let result = edit(&mut next)?;
        database_io(|| self.durable.transaction(|tx| persist(tx, &mut next)))
            .map_err(database_error)?;
        self.db = next;
        self.last_write = now();
        self.changed.send_replace(());
        Ok(result)
    }

    fn history(&self, sql: &str, key: Uuid) -> Result<Option<Run>> {
        self.durable
            .transaction(|tx| {
                let body: Option<String> = tx
                    .prepare_cached(sql)?
                    .query_row([key.to_string()], |row| row.get(0))
                    .optional()?;
                body.map(|raw| serde_json::from_str(&raw).context("decode archived runner state"))
                    .transpose()
            })
            .map_err(database_error)
    }

    pub(super) fn run(&self, id: Uuid) -> Result<Cow<'_, Run>> {
        if let Some(live) = self.db.runs.get(&id) {
            return Ok(Cow::Borrowed(live));
        }
        self.history("SELECT body FROM runner_history WHERE id=?", id)?
            .map(Cow::Owned)
            .ok_or(ApiError(StatusCode::NOT_FOUND, "runner_run_not_found"))
    }

    pub(super) fn duplicate(
        &self,
        input: &CreateRun,
        parent: Option<Uuid>,
    ) -> Result<Option<Json<Value>>> {
        let previous = match self
            .db
            .runs
            .values()
            .find(|run| run.request_id == input.request_id)
        {
            Some(live) => Cow::Borrowed(live),
            None => match self.history(
                "SELECT body FROM runner_history WHERE request_id=?",
                input.request_id,
            )? {
                Some(run) => Cow::Owned(run),
                None => return Ok(None),
            },
        };
        if previous.runner_id != input.runner_id
            || previous.config != input.config
            || previous.restock_from != parent
        {
            return Err(conflict("runner_request_id_conflict"));
        }
        Ok(Some(Json(previous.summary())))
    }

    pub(super) fn recent(&self) -> Result<Vec<Value>> {
        // Active runs can be older than a completed run. Merge both sets
        // before applying the public limit and preserve the UUID tie break.
        let history: Vec<Run> = self
            .durable
            .transaction(|tx| {
                let mut stmt = tx.prepare_cached(
                    "SELECT body FROM runner_history ORDER BY created_at DESC,id DESC LIMIT ?",
                )?;
                let mut rows = stmt.query([RECENT_RUNS])?;
                let mut result = Vec::new();
                while let Some(row) = rows.next()? {
                    let raw: String = row.get(0)?;
                    result.push(serde_json::from_str(&raw)?);
                }
                Ok(result)
            })
            .map_err(database_error)?;
        let mut runs: Vec<_> = self.db.runs.values().chain(&history).collect();
        runs.sort_unstable_by_key(|run| std::cmp::Reverse((run.created_at, run.id)));
        Ok(runs
            .into_iter()
            .take(RECENT_RUNS)
            .map(Run::summary)
            .collect())
    }

    // A restock source is already terminal. The source journal may be pruned
    // after the branch was queued, invalidating only the stored checkpoint.
    pub(super) fn forget_checkpoint(&self, id: Uuid) -> Result<()> {
        database_io(|| {
            self.durable.transaction(|tx| {
                tx.execute(
                    "UPDATE runner_history SET body=json_remove(body,'$.restock_checkpoint') WHERE id=?",
                    [id.to_string()],
                )?;
                Ok(())
            })
        }).map_err(database_error)
    }

    pub(super) fn require_live(&self, id: Uuid) -> Result<()> {
        if self.db.runs.contains_key(&id) {
            return Ok(());
        }
        let archived = self
            .durable
            .transaction(|tx| {
                Ok(tx
                    .prepare_cached("SELECT EXISTS(SELECT 1 FROM runner_history WHERE id=?)")?
                    .query_row([id.to_string()], |row| row.get::<_, bool>(0))?)
            })
            .map_err(database_error)?;
        Err(if archived {
            conflict("runner_lease_inactive")
        } else {
            unauthorized()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);
    impl Scratch {
        fn new() -> Self {
            Self(env::temp_dir().join(format!("runner-history-{}", Uuid::new_v4())))
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn run(n: u64, status: Status) -> Run {
        serde_json::from_value(json!({
            "id":Uuid::from_u128(n as u128),
            "request_id":Uuid::from_u128((n as u128) << 64),
            "runner_id":"builtin",
            "config":{
                "sceneId":"industrial-park-v1", "seed":42, "physics":"kinematic",
                "coordinators":1, "fault":"none", "maxTicks":500,
                "timeoutSeconds":180, "strategy":"planner"
            },
            "status":status, "created_at":n/3, "deadline":0, "lease_until":0,
            "archived":status.terminal(), "credentials":{}
        }))
        .unwrap()
    }

    fn count(store: &Storage) -> u64 {
        store
            .durable
            .transaction(|tx| {
                Ok(tx.query_row("SELECT COUNT(*) FROM runner_history", [], |row| row.get(0))?)
            })
            .unwrap()
    }

    #[test]
    fn old_history_is_indexed_once_and_retains_request_and_restock_identity() {
        let dir = Scratch::new();
        let mut old = Database::default();
        for i in 1..=4096 {
            let record = run(i, Status::Completed);
            old.runs.insert(record.id, record);
        }
        let mut parent = run(1, Status::Failed);
        parent.restock_checkpoint = Some(RestockCheckpoint {
            session_id: Uuid::new_v4(),
            admin_token: "test".into(),
            revision: 12,
        });
        old.runs.insert(parent.id, parent.clone());
        let pending = run(4097, Status::Queued);
        old.runs.insert(pending.id, pending.clone());
        let durable = Store::open(&dir.0).unwrap();
        durable
            .set_meta("runner_state", &serde_json::to_string(&old).unwrap())
            .unwrap();
        drop(old);

        let mut store = Storage::open(dir.0.clone()).unwrap();
        assert_eq!(count(&store), 4096);
        assert_eq!(store.db.runs.len(), 1);
        assert!(durable.get_meta("runner_state").unwrap().unwrap().len() < 1024);
        let list = store.recent().unwrap();
        assert_eq!(list.len(), RECENT_RUNS);
        for (i, item) in list.into_iter().enumerate() {
            assert_eq!(item["runId"], Uuid::from_u128(4097 - i as u128).to_string());
        }
        let mut input = CreateRun {
            request_id: parent.request_id,
            runner_id: parent.runner_id.clone(),
            config: parent.config.clone(),
        };
        assert_eq!(
            store.duplicate(&input, None).unwrap().unwrap().0,
            parent.summary()
        );
        assert_eq!(
            store.duplicate(&input, Some(pending.id)).unwrap_err().1,
            "runner_request_id_conflict"
        );
        input.config.seed += 1;
        assert_eq!(
            store.duplicate(&input, None).unwrap_err().1,
            "runner_request_id_conflict"
        );
        assert!(store.run(parent.id).unwrap().can_restock());
        store.forget_checkpoint(parent.id).unwrap();
        assert!(!store.run(parent.id).unwrap().can_restock());
        store
            .update(|db| {
                db.runs.get_mut(&pending.id).unwrap().status = Status::Cancelled;
                Ok(())
            })
            .unwrap();
        assert_eq!(
            store.require_live(pending.id).unwrap_err().1,
            "runner_lease_inactive"
        );
        assert_eq!(
            store.require_live(Uuid::nil()).unwrap_err().1,
            "runner_unauthorized"
        );
        drop(store);

        let store = Storage::open(dir.0.clone()).unwrap();
        assert!(store.db.runs.is_empty());
        assert_eq!(count(&store), 4097);
        assert_eq!(
            store.run(pending.id).unwrap().summary()["status"],
            "cancelled"
        );
        assert!(!store.run(parent.id).unwrap().can_restock());
    }

    #[test]
    fn failure_after_history_insert_keeps_the_live_run_and_does_not_notify() {
        let dir = Scratch::new();
        let mut store = Storage::open(dir.0.clone()).unwrap();
        let pending = run(1, Status::Queued);
        let id = pending.id;
        store
            .update(|db| {
                db.runs.insert(id, pending);
                Ok(())
            })
            .unwrap();
        let mut changes = store.changed.subscribe();
        store
            .durable
            .transaction(|tx| {
                tx.execute_batch(
                    "CREATE TRIGGER fail_live_write BEFORE UPDATE ON control_meta
                WHEN new.key='runner_state' BEGIN SELECT RAISE(ABORT, 'test failure'); END;",
                )?;
                Ok(())
            })
            .unwrap();
        let finish = |db: &mut Database| {
            db.runs.get_mut(&id).unwrap().status = Status::Cancelled;
            Ok(())
        };
        assert_eq!(store.update(finish).unwrap_err().1, "runner_storage_failed");
        assert!(!changes.has_changed().unwrap());
        assert_eq!(count(&store), 0);
        assert_eq!(store.run(id).unwrap().summary()["status"], "queued");
        let on_disk: Database =
            serde_json::from_str(&store.durable.get_meta("runner_state").unwrap().unwrap())
                .unwrap();
        assert!(on_disk.runs[&id].status == Status::Queued);
        store
            .durable
            .transaction(|tx| {
                tx.execute_batch("DROP TRIGGER fail_live_write")?;
                Ok(())
            })
            .unwrap();
        store.update(finish).unwrap();
        assert!(changes.has_changed().unwrap());
        changes.borrow_and_update();
        assert_eq!(count(&store), 1);
        assert!(store.db.runs.is_empty());
    }
}
