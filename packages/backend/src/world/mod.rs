mod camera;
mod catalog;
mod creations;
mod delta;
mod device;
mod diagnostics;
mod journal;
mod maintenance;
mod managed;
mod metrics;
mod public_assets;
mod replay;
mod session;
mod storage;
mod stream;
mod training;

use crate::{common::*, scenes};
use axum::{
    body::Bytes,
    extract::{Request, State},
    http::Method,
    middleware,
    routing::get,
    Router,
};
use box_physics::Simulation;
use serde_json::{json, Value};
use session::Session;
use std::{
    collections::HashMap,
    env,
    panic::{catch_unwind, AssertUnwindSafe},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex, MutexGuard,
    },
    time::Duration,
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

const SESSION_REQUESTS: usize = 64;

fn request_limit(sessions: usize) -> usize {
    // A full session queue must not consume the entire HTTP budget, even
    // when running a small instance with only one or two compute workers.
    (sessions * 16).clamp(2 * SESSION_REQUESTS, 1024)
}

fn enter_session(queue: &Arc<Semaphore>) -> Api<OwnedSemaphorePermit> {
    queue
        .clone()
        .try_acquire_owned()
        .map_err(|_| err(429, "session_busy"))
}

#[derive(Clone)]
pub struct World(Arc<Shared>);
struct Shared {
    preview: Option<crate::console::Preview>,
    registry: Mutex<Registry>,
    stopping: AtomicBool,
    runs: managed::Runs,
    training: training::Training,
    catalog: Arc<catalog::Catalog>,
    runtime: Value,
    limit: usize,
    parallelism: usize,
    slots: Arc<Semaphore>,
    sockets: Arc<Semaphore>,
    workers: Pool,
    requests: Arc<Semaphore>,
    archives: Pool,
    archive_downloads: Arc<Semaphore>,
    retention: Arc<tokio::sync::RwLock<()>>,
    dir: Option<PathBuf>,
    budget: usize,
    ttl: Duration,
}
struct Handle {
    state: Arc<tokio::sync::Mutex<Session>>,
    queue: Arc<Semaphore>,
    failed: AtomicBool,
    _slot: OwnedSemaphorePermit,
}
#[derive(Default)]
struct Registry {
    sessions: HashMap<String, Arc<Handle>>,
    creations: creations::Creations,
}
fn runtime(journals: bool, replay: bool) -> Value {
    const FILES: &[(&str, &str)] = include!(concat!(env!("OUT_DIR"), "/source_hashes.rs"));
    let mut sources = json!({"threebox-backend":env!("WORLD_DIGEST")});
    for &(file, digest) in FILES {
        sources[file] = digest.into();
    }
    let mut v = json!({"instanceId":Uuid::new_v4(),"platform":env::consts::OS,"arch":env::consts::ARCH,
        "rapierNativeVersion":"0.22.0","rapierPackage":"0.22.0",
        "sourceSha256":sources,
        "eventJournalEnabled":journals,"replayJournalEnabled":replay});
    for key in ["physics", "task", "communication", "navigation"]
        .into_iter()
        .chain(MODULES)
    {
        v[format!("{key}Backend")] = "rust".into();
    }
    for name in [
        "Rollback",
        "Route",
        "CollisionReplan",
        "ActivationPlanning",
        "AssignmentPlanning",
        "Stationary",
        "Work",
        "Activation",
        "Lifecycle",
        "Assignment",
        "Interruption",
        "Revocation",
        "Ending",
        "TaskEvents",
        "LifecycleEvents",
        "ActivationEvents",
        "RouteEvents",
        "StationaryEvents",
        "Proposal",
        "AgentObservation",
        "CoordinatorObservation",
        "TaskAdvance",
        "ActionAdvance",
        "Advance",
        "Initialization",
        "EnvironmentPlanning",
        "Time",
        "Finalization",
        "PeerEvents",
        "DispatchEvents",
        "AutomaticDispatch",
        "ReportEvents",
    ] {
        v[format!("world{name}Version")] = 1.into()
    }
    v
}
const MODULES: [&str; 13] = [
    "worldLedger",
    "worldMotion",
    "worldTasks",
    "worldExecution",
    "worldActions",
    "worldPeer",
    "worldReports",
    "worldDispatch",
    "worldResources",
    "worldPerceptions",
    "worldEnvironment",
    "worldRequests",
    "worldControl",
];
impl World {
    pub fn new() -> anyhow::Result<Self> {
        let limit = setting("BOX_WORLD_WORKERS", 16, 1, 256)?;
        let available = std::thread::available_parallelism().map_or(2, usize::from);
        let parallelism = setting("BOX_WORLD_PARALLELISM", available.min(16), 1, 256)?;
        let budget = setting("BOX_HISTORY_BYTES", 16 << 20, 1, 256 << 20)?;
        let dir = env::var_os("BOX_EVENT_JOURNAL_DIR")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        if let Some(dir) = &dir {
            private_dir(dir)?
        }
        let replay = env_or("BOX_REPLAY_JOURNAL", "0") == "1";
        anyhow::ensure!(
            !replay || dir.is_some(),
            "BOX_REPLAY_JOURNAL requires BOX_EVENT_JOURNAL_DIR"
        );
        let ttl = Duration::from_millis(
            setting("BOX_SESSION_TTL_MS", 3600000, 100, 31_536_000_000)? as u64,
        );
        let retention = Duration::from_millis(setting(
            "BOX_JOURNAL_RETENTION_MS",
            604800000,
            100,
            31_536_000_000,
        )? as u64);
        let runs = managed::Runs::new()?;
        let training = training::Training::new(&runs)?;
        let world = Self(Arc::new(Shared {
            preview: (env_or("BOX_WORLD_API_ONLY", "") != "1")
                .then(crate::console::Preview::new)
                .transpose()?,
            registry: Mutex::new(Registry::default()),
            stopping: AtomicBool::new(false),
            runs,
            training,
            catalog: Arc::new(catalog::Catalog::new()),
            runtime: runtime(dir.is_some(), replay),
            dir,
            ttl,
            limit,
            budget,
            parallelism,
            slots: Arc::new(Semaphore::new(limit)),
            sockets: Arc::new(Semaphore::new(limit * 64)),
            requests: Arc::new(Semaphore::new(request_limit(limit))),
            workers: Pool::new(parallelism).with_journal_io(limit.min(32)),
            archives: Pool::new(parallelism.clamp(1, 4)),
            archive_downloads: Arc::new(Semaphore::new(4)),
            retention: Arc::default(),
        }));
        world.maintain_archives(retention);
        world.maintain();
        Ok(world)
    }
    fn registry(&self) -> MutexGuard<'_, Registry> {
        self.0.registry.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn health(&self) -> Value {
        let mut features = json!({"droneTraining":1,"primitiveDeviceActions":1,"sceneGeometryEditing":1,"managedRunLifecycle":1,"explicitAgentSpawns":1,"taskFlow":1,"idempotentCreation":1,"idempotentStep":1,"observerAccess":1,"decisionPreconditions":1});
        for name in MODULES {
            features[name] = 1.into()
        }
        // Do not wait for a busy session to answer a health probe.
        let (active, failed) = {
            let registry = self.registry();
            (
                registry.sessions.len(),
                registry
                    .sessions
                    .values()
                    .filter(|h| h.failed.load(Ordering::Relaxed))
                    .count(),
            )
        };
        let training = self.0.training.count();
        let limit = self.0.limit;
        let starting = limit.saturating_sub(self.0.slots.available_permits() + active + training);
        // Health can expose more build diagnostics than the portable recording
        // context understood by existing readers.
        let mut runtime = self.0.runtime.clone();
        extend(
            &mut runtime,
            json!({"backend":"rust","backendVersion":env!("CARGO_PKG_VERSION"),"operatingEnergyVersion":1}),
        );
        json!({"ok":true,"protocol":3,"features":features,"runtime":runtime,
            "trainingProcesses":{"active":training,"limit":limit},"worldProcesses":{"limit":limit,"sessionLimit":limit,"active":active,"starting":starting,"failed":failed},
            "scheduler":{"model":"tokio","parallelism":self.0.parallelism,"activeSessions":active,
                "startingSessions":starting,"historyBytesPerSession":self.0.budget,
                "requestLimit":request_limit(limit),"sessionRequestLimit":SESSION_REQUESTS}})
    }
    // The registry is never locked during a simulation, disk access or await.
    // Queue on the individual session *before* taking a shared CPU permit.
    async fn access<T: Send + 'static>(
        &self,
        id: &str,
        f: impl FnOnce(&mut Session) -> Api<T> + Send + 'static,
    ) -> Api<T> {
        self.access_with_cache(id, |_| None, f).await
    }
    async fn access_with_cache<T: Send + 'static>(
        &self,
        id: &str,
        hit: impl FnOnce(&mut Session) -> Option<Api<T>> + Send,
        f: impl FnOnce(&mut Session) -> Api<T> + Send + 'static,
    ) -> Api<T> {
        let handle = self
            .registry()
            .sessions
            .get(id)
            .cloned()
            .ok_or_else(|| err(404, "session_not_found"))?;
        let entry = enter_session(&handle.queue)?;
        let mut session = handle.state.clone().lock_owned().await;
        if session.closed {
            return Err(err(404, "session_not_found"));
        }
        if let Some(result) = hit(&mut session) {
            return result;
        }
        let world = self.clone();
        self.0
            .workers
            .run(move || {
                let _entry = entry;
                let response =
                    catch_unwind(AssertUnwindSafe(|| f(&mut session))).unwrap_or_else(|_| {
                        session.failure = Some("world_step_failed");
                        session.set_running(false);
                        Err(err(503, "world_step_failed"))
                    });
                if session.failure.is_some() {
                    handle.failed.store(true, Ordering::Relaxed);
                }
                if session.closed {
                    world.retire(&session.id)
                }
                response
            })
            .await
    }
    fn reserve(&self) -> Api<OwnedSemaphorePermit> {
        self.0
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| err(429, "session_limit"))
    }
    fn retire(&self, id: &str) {
        if let Err(e) = self
            .0
            .runs
            .save(json!({"id":id,"status":"suspended","reason":"worker_retired"}))
        {
            tracing::warn!(code = e.code(), "failed to persist world retirement")
        }
        let mut registry = self.registry();
        registry.sessions.remove(id);
        registry.creations.retire(id);
    }
    fn install(
        &self,
        slot: OwnedSemaphorePermit,
        session: Session,
        key: Option<creations::Key>,
    ) -> Api<()> {
        let id = session.id.clone();
        self.0.runs.save(json!({"id":id,"kind":"world","status":"active","capabilities":["cancel"],"reportPath":format!("/event-journals/{id}/replay")}))?;
        let handle = Arc::new(Handle {
            state: Arc::new(tokio::sync::Mutex::new(session)),
            queue: Arc::new(Semaphore::new(SESSION_REQUESTS)),
            failed: AtomicBool::new(false),
            _slot: slot,
        });
        let mut registry = self.registry();
        if self.0.stopping.load(Ordering::Acquire) {
            return Err(err(503, "server_stopping"));
        }
        if let Some(key) = key {
            registry.creations.attach(key, &id);
        }
        registry.sessions.insert(id, handle);
        Ok(())
    }
    fn make(
        &self,
        input: &Value,
        key: Option<creations::Key>,
        slot: OwnedSemaphorePermit,
    ) -> Api<Bytes> {
        let scene = scenes::scene(input).map_err(bad)?;
        let experiment = diagnostics::validate_experiment(&scene, input)?;
        if input
            .get("sensorMode")
            .is_some_and(|mode| mode != "rapier" && mode != "geometry")
        {
            return Err(bad("invalid_sensor_mode"));
        }
        if input["sensorMode"] == "rapier" && input["physicsMode"] != "rapier" {
            return Err(bad("ray_sensor_backend_unavailable"));
        }
        let sim = Simulation::create(&scene, input).map_err(|e| bad(&e.to_string()))?;
        let (session, response) = Session::new(
            sim,
            scene,
            experiment,
            &self.0.runtime,
            None,
            self.0.dir.as_deref(),
            self.0.budget,
        )?;
        self.install(slot, session, key)?;
        Ok(response)
    }
    async fn shutdown_sessions(&self) {
        // WebSocket upgrades and cancelled clients can still own handles
        // after the HTTP server drains. Close every registered session under
        // its own lock instead of relying on the last Arc to be dropped.
        let handles: Vec<_> = self.registry().sessions.values().cloned().collect();
        futures_util::future::join_all(handles.into_iter().map(|handle| async move {
            let mut session = handle.state.clone().lock_owned().await;
            let result = self
                .0
                .workers
                .run(move || {
                    session.close("server_shutdown");
                    if let Some(failure) = session.journal.as_ref().and_then(|j| j.failure.as_ref())
                    {
                        return Err(failure.clone());
                    }
                    Ok(())
                })
                .await;
            if let Err(error) = result {
                tracing::warn!(
                    code = error.code(),
                    "could not finish world journal during shutdown"
                );
            }
        }))
        .await;
    }
    fn maintain(&self) {
        let weak = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            let mut timer = tokio::time::interval(Duration::from_millis(50));
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut prune = tokio::time::Instant::now();
            loop {
                timer.tick().await;
                let Some(shared) = weak.upgrade() else { break };
                if shared.stopping.load(Ordering::Acquire) {
                    break;
                }
                let world = Self(shared);
                if tokio::time::Instant::now() >= prune {
                    prune = tokio::time::Instant::now() + Duration::from_secs(60);
                    world.registry().creations.prune(now());
                }
                world.tick_training();
                let handles: Vec<_> = world.registry().sessions.values().cloned().collect();
                for handle in handles {
                    let Ok(mut session) = handle.state.clone().try_lock_owned() else {
                        continue;
                    };
                    session.subscribers.retain(stream::Subscriber::alive);
                    let expired = !session.running
                        && session.subscribers.is_empty()
                        && session.last_activity.elapsed() >= world.0.ttl;
                    if session.closed || !expired && !session.running {
                        continue;
                    }
                    let job = world.clone();
                    tokio::spawn(async move {
                        let pool = job.0.workers.clone();
                        let _ = pool
                            .run(move || {
                                if expired {
                                    session.close("expired");
                                    job.retire(&session.id);
                                    return Ok(());
                                }
                                let result = catch_unwind(AssertUnwindSafe(|| {
                                    for _ in 0..session.speed {
                                        if !session.running || !session.step()? {
                                            break;
                                        }
                                    }
                                    Ok::<(), ApiError>(())
                                }));
                                if !matches!(result, Ok(Ok(()))) {
                                    session.failure.get_or_insert("world_step_failed");
                                    handle.failed.store(true, Ordering::Relaxed);
                                    session.set_running(false);
                                }
                                Ok(())
                            })
                            .await;
                    });
                }
            }
        });
    }
}
static CATALOG: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../world/scenes/industrial-catalog.json"
    ))
    .unwrap()
});
async fn request(State(world): State<World>, req: Request) -> Api {
    if let Some(preview) = &world.0.preview {
        let path = req.uri().path();
        if ((path == "/" || path.starts_with("/lunar/"))
            && matches!(*req.method(), Method::GET | Method::HEAD))
            || path.starts_with("/control/")
        {
            return preview.handle(req).await;
        }
    }
    let (parts, body) = req.into_parts();
    let uri = parts.uri;
    let method = parts.method;
    let headers = parts.headers;
    let paths: Vec<_> = uri.path().trim_start_matches('/').split('/').collect();
    if method == Method::GET && uri.path() == "/health" {
        return Ok(ok(&world.health()));
    }
    let _permit = world
        .0
        .requests
        .clone()
        .try_acquire_owned()
        .map_err(|_| err(429, "server_busy"))?;
    if matches!(method, Method::GET | Method::HEAD) && public_assets::matches(uri.path()) {
        return public_assets::serve(&world.0.archives, uri.path(), method == Method::HEAD).await;
    }
    if let ["training", "v1", rest @ ..] = paths.as_slice() {
        return world
            .training_http(rest, method, &uri, &headers, body)
            .await;
    }
    if let ["runtime", "v1", "runs", rest @ ..] = paths.as_slice() {
        return world
            .managed(rest, method, uri.clone(), &headers, body)
            .await;
    }
    if let ["sessions", id, "catalog", ..] = paths.as_slice() {
        return catalog::handle(&world, id, method, &uri, &headers, body).await;
    }
    let input = if method == Method::POST || method == Method::DELETE {
        let max = if matches!(uri.path(), "/sessions" | "/scene-diagnostics") {
            65536
        } else {
            16384
        };
        parse(&read(body, max).await?)?
    } else {
        Value::Null
    };
    match (method.as_str(), paths.as_slice()) {
        ("GET", ["industrial-park", op @ ("catalog" | "tasks")]) => {
            let q = query(&uri);
            let id = q
                .get("sceneId")
                .map(String::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("industrial-park-v2");
            CATALOG
                .get(id)
                .map(|v| ok(&v[*op]))
                .ok_or_else(|| err(404, "industrial_park_scene_not_found"))
        }
        ("POST", ["scene-diagnostics"]) => {
            world
                .0
                .workers
                .run(move || diagnostics::analyze(input))
                .await
        }
        ("POST", ["sessions"]) => {
            let replay = headers
                .get("x-3dbox-creation-replay-only")
                .is_some_and(|h| h == "1");
            Ok(json_bytes(201, world.create(input, replay).await?))
        }
        (_, ["sessions", id, ..]) => {
            let id = id.to_string();
            if method == Method::GET
                && matches!(
                    paths.as_slice(),
                    ["sessions", _]
                        | ["sessions", _, ""]
                        | ["sessions", _, "observations", _]
                        | ["sessions", _, "coordinator", "observation"]
                )
            {
                let (query, auth) = (uri.clone(), headers.clone());
                world
                    .access_with_cache(
                        &id,
                        move |s| s.cached_get(&query, &auth),
                        move |s| s.request(method, &uri, &headers, &input),
                    )
                    .await
            } else {
                world
                    .access(&id, move |s| s.request(method, &uri, &headers, &input))
                    .await
            }
        }
        (_, ["event-journals", id, ..]) if paths.len() <= 3 => {
            world
                .journal(
                    id,
                    method,
                    &uri,
                    &headers,
                    paths.get(2).copied().unwrap_or_default(),
                    input,
                )
                .await
        }
        _ => Err(missing()),
    }
}
pub fn router(world: World) -> Router {
    Router::new()
        .route("/stream", get(stream::upgrade))
        .fallback(request)
        .layer(middleware::from_fn(check_world_origin))
        .with_state(world)
}
pub async fn start() -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind(address("WORLD", 8787)?).await?;
    println!("World API: http://{}", listener.local_addr()?);
    run(listener, World::new()?).await
}
pub async fn run(listener: tokio::net::TcpListener, world: World) -> anyhow::Result<()> {
    let result = serve("world", listener, router(world.clone())).await;
    world.0.stopping.store(true, Ordering::Release);
    tokio::join!(world.shutdown_sessions(), world.shutdown_training());
    result
}
