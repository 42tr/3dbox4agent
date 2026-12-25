mod course;
mod flight;
mod geometry;
mod library;
mod navigation;
mod sensors;
const SAFE: u64 = (1u64 << 53) - 1;
fn request_key(key: &str) -> bool {
    key.len() >= 16 && crate::common::token_id(key, 64)
}
mod leaderboard;
const ENGINE: &str = env!("TRAINING_DIGEST");
fn compatible(hash: &str, config: &serde_json::Value) -> bool {
    if matches!(
        hash,
        ENGINE | "bec0cf593213030022ef04bd570152b720bb1406ee78c120d650fde72c49403b"
    ) {
        return true;
    }
    let gates = crate::common::array(&config["gates"]);
    if gates.iter().any(|g| g.get("suspensionHeight").is_some()) {
        return false;
    }
    // Prior reference and deployment engines did not support per-gate mounts.
    if matches!(
        hash,
        "01dc714f749e256ba76cd0363f594be984d50f1541acbc69a4f0dd3a42e3caf0"
            | "e2d1255c7d7a2eae17762f61878edd192cb7ef70d656c2ba0b7c8c837b297425"
    ) {
        return true;
    }
    if gates
        .iter()
        .any(|g| g["shape"] != "square" && g["shape"] != "circle")
    {
        return false;
    }
    if matches!(
        hash,
        "cfdb55a1adf75a2545e74d0134c0809ce45bac5123a91de70eca923eb73684ab"
            | "b56ff4f1ac15823f53a1d03bb3418053237d0e53be73319216e1fe61357f3c4a"
    ) {
        return true;
    }
    if ["flightModel", "navigation", "sensors"]
        .iter()
        .any(|&k| config.get(k).is_some())
    {
        return false;
    }
    hash == "da0babeb73533ae4e11a319f66fd2d2e0a7eccf3abf15f364c7cb5b12be7d7f4"
        || hash == "a1b838c24fd48b57e66ea56452eed8d6f92accb4179229b6e61b669705978b3a"
            && config.get("difficulty").is_none()
            && config.get("scoring").is_none()
}
mod history;
mod http;
mod session;
use super::{managed::Runs, World};
use crate::common::*;
use course::Course;
use flight::Flight;
use history::History;
use library::Library;
use serde_json::{json, Value};
use session::Session;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};
use tokio::sync::{watch, Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore};

fn fields(v: &Value, keys: &[&str]) -> Api<()> {
    if !course::keys(v, keys) {
        return Err(bad("invalid_fields"));
    }
    Ok(())
}
fn absent() -> ApiError {
    err(404, "training_session_not_found")
}
struct Handle {
    state: Arc<AsyncMutex<Session>>,
    wake: watch::Sender<u64>,
    queue: Arc<Semaphore>,
    _slot: OwnedSemaphorePermit,
}
#[derive(Clone)]
struct Receipt {
    signature: String,
    id: String,
    expires: Instant,
}
#[derive(Default)]
struct Registry {
    sessions: HashMap<String, Arc<Handle>>,
    summaries: HashMap<String, Value>,
    creations: HashMap<String, Receipt>,
    recoveries: HashMap<String, Receipt>,
    operations: HashMap<String, (String, Value)>,
}
impl Registry {
    fn prune(&mut self) {
        let now = Instant::now();
        self.creations.retain(|_, entry| entry.expires > now);
        self.recoveries.retain(|_, entry| entry.expires > now);
    }
    fn summary(&self, id: &str) -> Option<String> {
        self.summaries
            .iter()
            .find_map(|(key, value)| (value["id"] == id).then(|| key.clone()))
    }
    fn active(&self) -> HashMap<String, Value> {
        self.summaries
            .values()
            .map(|v| (s(&v["id"]).to_string(), v.clone()))
            .collect()
    }
    fn refresh(&mut self, session: &Session) {
        if session.live() && session.retired.is_none() {
            self.summaries.insert(session.id.clone(), session.memory());
        } else {
            self.summaries.remove(&session.id);
        }
        if session.retired.is_some() {
            self.sessions.remove(&session.id);
        }
    }
    fn install(&mut self, session: Session, slot: OwnedSemaphorePermit) {
        self.refresh(&session);
        let id = session.id.clone();
        let handle = Handle {
            wake: watch::channel(session.run.state.tick).0,
            state: Arc::new(AsyncMutex::new(session)),
            queue: Arc::new(Semaphore::new(super::SESSION_REQUESTS)),
            _slot: slot,
        };
        self.sessions.insert(id, Arc::new(handle));
    }
}
struct Prepared {
    course: Arc<Course>,
    baseline: Value,
}
pub struct Training {
    registry: Mutex<Registry>,
    library: Option<Library>,
    history: Option<History>,
    prepared: Mutex<VecDeque<(String, Arc<Prepared>)>>,
    creation: Vec<Arc<AsyncMutex<()>>>,
    maintenance: Arc<AsyncMutex<()>>,
    commands: Arc<AsyncMutex<()>>,
    checkpoint: Duration,
    lease: Duration,
    ttl: Duration,
}
impl Training {
    pub fn new(runs: &Runs) -> anyhow::Result<Self> {
        let (library, history) = if runs.enabled() {
            (
                Some(Library::new(&runs.dir)?),
                Some(History::new(&runs.dir)?),
            )
        } else {
            (None, None)
        };
        Ok(Self {
            registry: Mutex::default(),
            library,
            history,
            prepared: Mutex::default(),
            creation: (0..64).map(|_| Arc::new(AsyncMutex::new(()))).collect(),
            maintenance: Arc::new(AsyncMutex::new(())),
            commands: Arc::new(AsyncMutex::new(())),
            checkpoint: Duration::from_millis(
                setting("BOX_TRAINING_CHECKPOINT_MS", 1000, 1, 60000)? as u64,
            ),
            lease: Duration::from_millis(setting("BOX_TRAINING_LEASE_MS", 3000, 100, 60000)? as u64),
            ttl: Duration::from_millis(
                setting("BOX_TRAINING_TTL_MS", 1800000, 100, 31_536_000_000)? as u64,
            ),
        })
    }
    fn registry(&self) -> MutexGuard<'_, Registry> {
        self.registry.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn ids(&self) -> HashSet<String> {
        self.registry().sessions.keys().cloned().collect()
    }
    pub fn count(&self) -> usize {
        self.registry().sessions.len()
    }
    fn history(&self) -> Api<&History> {
        self.history
            .as_ref()
            .ok_or_else(|| err(503, "history_unconfigured"))
    }
    fn library(&self) -> Api<&Library> {
        self.library
            .as_ref()
            .ok_or_else(|| err(503, "course_storage_unconfigured"))
    }
    fn prepare(
        &self,
        key: String,
        create: impl FnOnce() -> Api<Arc<Course>>,
    ) -> Api<Arc<Prepared>> {
        let cache = || self.prepared.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, result)) = cache().iter().find(|(k, _)| *k == key) {
            return Ok(result.clone());
        }
        let course = create()?;
        let baseline = Flight::baseline_test(course.clone(), false)?;
        let result = Arc::new(Prepared { course, baseline });
        let mut cache = cache();
        if let Some((_, prior)) = cache.iter().find(|(k, _)| *k == key) {
            return Ok(prior.clone());
        }
        if cache.len() >= 8 {
            cache.pop_front();
        }
        cache.push_back((key, result.clone()));
        Ok(result)
    }
    fn create(&self, input: &Value) -> Api<Session> {
        let reference = &input["courseRef"];
        let prepared = if let Some(r) = input.get("courseRef") {
            fields(r, &["id", "version"])?;
            if !r["id"].is_string() || !(1..=SAFE).contains(&u(&r["version"])) {
                return Err(bad("invalid_course_reference"));
            }
            let row = self.library()?.get(s(&r["id"]), Some(u(&r["version"])))?;
            self.prepare(format!("saved:{}", s(&row["courseHash"])), || {
                Course::presentation(&row["course"])
            })?
        } else if let Some(d) = input.get("draft") {
            self.prepare(hash(canonical(d)), || Course::compile(d, 1))?
        } else {
            let id = s(&input["presetId"]);
            self.prepare(format!("preset:{id}"), || Course::preset(id))?
        };
        Ok(Session::new(
            Flight::new(prepared.course.clone()),
            prepared.baseline.clone(),
            reference.clone(),
            input,
        ))
    }
    fn lookup(&self, id: &str) -> Api<Arc<Handle>> {
        self.registry().sessions.get(id).cloned().ok_or_else(absent)
    }
}

impl World {
    fn training(&self) -> &Training {
        &self.0.training
    }
    fn run_training<T>(
        &self,
        session: &mut Session,
        handle: &Handle,
        f: impl FnOnce(&mut Session, &Training) -> Api<T>,
    ) -> Api<T> {
        if session.retired.is_some() {
            return Err(absent());
        }
        let prior = (
            session.run.state.revision,
            session.run.state.episode,
            session.run.state.status,
            session.history_revision,
            session.deleted,
        );
        let result =
            catch_unwind(AssertUnwindSafe(|| f(session, self.training()))).unwrap_or_else(|_| {
                session.pause();
                session.retired = Some("crashed");
                Err(err(503, "training_step_failed"))
            });
        let next = (
            session.run.state.revision,
            session.run.state.episode,
            session.run.state.status,
            session.history_revision,
            session.deleted,
        );
        if prior != next || session.retired.is_some() {
            let saved = session.update(&self.0.runs);
            self.training().registry().refresh(session);
            handle.wake.send_replace(session.run.state.tick);
            saved?;
        }
        result
    }
    async fn training_access<T: Send + 'static>(
        &self,
        id: &str,
        f: impl FnOnce(&mut Session, &Training) -> Api<T> + Send + 'static,
    ) -> Api<T> {
        let handle = self.training().lookup(id)?;
        let permit = super::enter_session(&handle.queue)?;
        self.training_in_slot(handle, permit, f)
            .await
            .map(|(reply, _)| reply)
    }
    async fn training_in_slot<T: Send + 'static>(
        &self,
        handle: Arc<Handle>,
        permit: OwnedSemaphorePermit,
        f: impl FnOnce(&mut Session, &Training) -> Api<T> + Send + 'static,
    ) -> Api<(T, OwnedSemaphorePermit)> {
        let mut session = handle.state.clone().lock_owned().await;
        let job = self.clone();
        self.0
            .workers
            .run(move || {
                let reply = job.run_training(&mut session, &handle, f)?;
                Ok((reply, permit))
            })
            .await
    }
    pub(super) fn tick_training(&self) {
        let sessions: Vec<_> = self
            .training()
            .registry()
            .sessions
            .values()
            .cloned()
            .collect();
        for handle in sessions {
            let Ok(mut session) = handle.state.clone().try_lock_owned() else {
                continue;
            };
            if session.retired.is_some() || !session.needs_tick(self.training()) {
                continue;
            }
            let job = self.clone();
            tokio::spawn(async move {
                let pool = job.0.workers.clone();
                let _ = pool
                    .run(move || job.run_training(&mut session, &handle, Session::tick))
                    .await;
            });
        }
    }
    pub(super) async fn shutdown_training(&self) {
        for id in self.training().ids() {
            if let Err(e) = self
                .training_access(&id, |session, service| {
                    session.pause();
                    session.persist(service, true, false, "shutdown")?;
                    session.retired = Some("suspended");
                    Ok(())
                })
                .await
            {
                tracing::warn!(error = e.code(), "could not save training during shutdown")
            }
        }
    }
}
