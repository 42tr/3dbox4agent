//! Shared persistence primitives. These are used only from blocking workers.
use crate::common::*;
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::Duration,
};

pub struct Store {
    file: PathBuf,
    db: Mutex<Connection>,
}
impl Store {
    pub fn open(dir: &Path, name: &str, schema: &str) -> anyhow::Result<Self> {
        private_dir(dir)?;
        let file = database_path(&dir.join(name))?;
        let db = Connection::open_with_flags(
            &file,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch("PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON;")?;
        db.execute_batch(schema)?;
        Ok(Self {
            file,
            db: Mutex::new(db),
        })
    }
    pub fn db(&self) -> MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn transaction<T>(&self, f: impl FnOnce(&Connection) -> Api<T>) -> Api<T> {
        let mut db = self.db();
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let result = f(&tx)?;
        tx.commit().map_err(internal)?;
        Ok(result)
    }
    // A dedicated read transaction pins a consistent WAL snapshot while a
    // bounded export is encoded, without blocking the writer connection.
    pub fn snapshot<T>(&self, f: impl FnOnce(&Connection) -> Api<T>) -> Api<T> {
        let mut db = Connection::open_with_flags(
            &self.file,
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(internal)?;
        let tx = db.transaction().map_err(internal)?;
        let result = f(&tx)?;
        tx.commit().map_err(internal)?;
        Ok(result)
    }
    pub fn bytes(&self) -> u64 {
        ["", "-wal", "-shm"]
            .iter()
            .map(|suffix| {
                let mut name = self.file.as_os_str().to_owned();
                name.push(suffix);
                std::fs::metadata(name).map(|m| m.len()).unwrap_or(0)
            })
            .sum()
    }
}
pub fn timestamp(old: &Value) -> String {
    let previous = old
        .as_str()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map_or(0, |t| t.timestamp_millis() + 1);
    DateTime::<Utc>::from_timestamp_millis(previous.max(now() as i64))
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}
pub fn date(value: &str) -> bool {
    DateTime::parse_from_rfc3339(value).is_ok_and(|t| {
        t.with_timezone(&Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true)
            == value
    })
}
pub fn data(text: &str) -> Api<Value> {
    crate::unicode::decode(text.as_bytes()).map_err(internal)
}
pub fn text(v: &Value) -> String {
    String::from_utf8(encode(v)).unwrap()
}
