use axum::{
    body::{Body, Bytes},
    extract::Request,
    http::{header, HeaderMap, Uri},
    middleware::Next,
    response::{IntoResponse, Response},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::Client;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env,
    io::Write,
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;
use url::Url;
use uuid::Uuid;

pub type Api<T = Response> = Result<T, ApiError>;
#[derive(Clone, Debug)]
pub struct ApiError(pub u16, pub Value);
impl ApiError {
    pub fn code(&self) -> &str {
        self.1["error"].as_str().unwrap_or("internal_error")
    }
    pub fn with(mut self, key: &str, v: impl Into<Value>) -> Self {
        self.1[key] = v.into();
        self
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut r = response(self.0, &self.1);
        if self.0 == 429 || self.0 == 503 {
            r.headers_mut()
                .insert(header::RETRY_AFTER, "1".parse().unwrap());
        }
        r
    }
}
pub fn err(status: u16, code: &str) -> ApiError {
    ApiError(status, json!({"error":code}))
}
pub fn bad(code: &str) -> ApiError {
    err(400, code)
}
pub fn conflict(code: &str) -> ApiError {
    err(409, code)
}
pub fn forbidden() -> ApiError {
    err(403, "forbidden")
}
pub fn missing() -> ApiError {
    err(404, "not_found")
}
pub fn auth_error() -> ApiError {
    err(401, "unauthorized")
}
pub fn internal<E: std::fmt::Display>(e: E) -> ApiError {
    tracing::error!(error=%e,"backend operation failed");
    err(500, "internal_error")
}
pub fn response(status: u16, data: &impl Serialize) -> Response {
    json_bytes(status, encode(data))
}
pub fn json_bytes(status: u16, data: impl Into<Body>) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(data.into())
        .unwrap()
}
pub fn ok(v: &Value) -> Response {
    response(200, v)
}
pub fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
pub fn n(v: &Value) -> f64 {
    v.as_f64().unwrap_or_default()
}
pub fn u(v: &Value) -> u64 {
    v.as_u64().unwrap_or_default()
}
pub fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
pub fn token_id(v: &str, max: usize) -> bool {
    !v.is_empty()
        && v.len() <= max
        && v.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}
pub fn hex_id(v: &str) -> bool {
    v.len() == 64
        && v.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
pub fn uuid(v: &str) -> bool {
    v.len() == 36 && Uuid::parse_str(v).is_ok_and(|id| id.hyphenated().to_string() == v)
}
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn hash(b: impl AsRef<[u8]>) -> String {
    hex(&Sha256::digest(b))
}
pub fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("system randomness");
    bytes
}
pub fn token() -> String {
    URL_SAFE_NO_PAD.encode(random::<32>())
}
pub fn same(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).into()
}
pub fn bearer(headers: &HeaderMap) -> Option<&str> {
    let mut all = headers.get_all(header::AUTHORIZATION).iter();
    let value = all.next()?.to_str().ok()?.strip_prefix("Bearer ")?;
    (!value.is_empty() && all.next().is_none()).then_some(value)
}
pub fn env_or(name: &str, default: &str) -> String {
    env::var(name)
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default.into())
}
pub fn setting(name: &str, default: usize, min: usize, max: usize) -> anyhow::Result<usize> {
    let v = env_or(name, &default.to_string()).parse::<usize>()?;
    anyhow::ensure!(
        (min..=max).contains(&v),
        "{name} must be between {min} and {max}"
    );
    Ok(v)
}
pub fn data_path(name: &str, default: impl Into<PathBuf>) -> PathBuf {
    env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default.into())
}
pub fn address(prefix: &str, port: u16) -> anyhow::Result<SocketAddr> {
    let ip = env_or(&format!("{prefix}_BIND"), "127.0.0.1")
        .parse::<IpAddr>()
        .map_err(|_| anyhow::anyhow!("invalid {prefix}_BIND"))?;
    let port = setting(
        &format!("{prefix}_PORT"),
        port as usize,
        0,
        u16::MAX as usize,
    )?;
    Ok((ip, port as u16).into())
}
pub fn origin(name: &str, default: &str) -> anyhow::Result<String> {
    let u = Url::parse(&env_or(name, default))?;
    anyhow::ensure!(
        matches!(u.scheme(), "http" | "https")
            && u.host().is_some()
            && u.username().is_empty()
            && u.password().is_none()
            && u.path() == "/"
            && u.query().is_none()
            && u.fragment().is_none(),
        "{name} must be an HTTP(S) origin"
    );
    Ok(u.origin().ascii_serialization())
}
pub fn client() -> anyhow::Result<Client> {
    Ok(Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .pool_idle_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(16)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()?)
}
pub fn private_dir(path: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(path)
}
pub fn create_file(path: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.write(true).create_new(true).open(path)
}
pub fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().unwrap_or(Path::new("."));
    private_dir(parent)?;
    let tmp = parent.join(format!(".{}.tmp", Uuid::new_v4()));
    let mut file = create_file(&tmp)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&tmp, path)?;
        #[cfg(unix)]
        std::fs::File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(tmp);
    }
    result
}
pub fn query(uri: &Uri) -> HashMap<String, String> {
    url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect()
}
pub async fn read(body: Body, max: usize) -> Api<Bytes> {
    use axum::body::HttpBody;
    if body.size_hint().lower() > max as u64 {
        return Err(err(413, "body too large"));
    }
    tokio::time::timeout(Duration::from_secs(60), axum::body::to_bytes(body, max))
        .await
        .map_err(|_| err(408, "request_timeout"))?
        .map_err(|_| err(413, "body too large"))
}
pub fn parse(data: &[u8]) -> Api<Value> {
    if data.is_empty() {
        return Ok(json!({}));
    }
    crate::unicode::decode(data).map_err(|_| bad("invalid_json"))
}

// The wire format and legacy journal hashes use ECMAScript number formatting.
struct Numbers;
impl serde_json::ser::Formatter for Numbers {
    fn write_string_fragment<W: ?Sized + Write>(
        &mut self,
        w: &mut W,
        value: &str,
    ) -> std::io::Result<()> {
        crate::unicode::write(w, value)
    }
    fn write_f64<W: ?Sized + Write>(&mut self, w: &mut W, v: f64) -> std::io::Result<()> {
        w.write_all(ryu_js::Buffer::new().format_finite(v).as_bytes())
    }
}
pub fn encode<T: Serialize + ?Sized>(v: &T) -> Vec<u8> {
    let mut bytes = Vec::new();
    v.serialize(&mut serde_json::Serializer::with_formatter(
        &mut bytes, Numbers,
    ))
    .expect("serializable wire type");
    bytes
}
pub fn canonical(v: &Value) -> Vec<u8> {
    canonical_inner(v, None)
}

// A separate, bounded encoder per journal writer or replay reader. Reuse
// bytes only for the exact matching prefix; mutable actions can change at
// any index. This never skips a field or changes the bytes being hashed.
#[derive(Default)]
struct EncodedList {
    rows: Vec<Value>,
    ends: Vec<usize>,
    bytes: Vec<u8>,
}
impl EncodedList {
    fn encode(&mut self, values: &[Value]) -> &[u8] {
        let common = self.rows.iter().zip(values).take_while(|(a,b)| a == b).count();
        self.rows.truncate(common);
        self.ends.truncate(common);
        self.bytes.truncate(self.ends.last().copied().unwrap_or(0));
        if common == 0 {
            self.bytes.push(b'[');
        }
        for (i, value) in values.iter().enumerate().skip(common) {
            if i > 0 { self.bytes.push(b','); }
            self.bytes.extend(canonical(value));
            self.ends.push(self.bytes.len());
            self.rows.push(value.clone());
        }
        self.bytes.push(b']');
        &self.bytes
    }
}

#[derive(Default)]
pub struct FrameEncoder {
    events: EncodedList,
    actions: EncodedList,
}
impl FrameEncoder {
    pub fn encode(&mut self, world: &Value) -> Vec<u8> {
        if world["sceneId"] == box_physics::GARDEN_MAZE_ID {
            canonical_inner(world, Some(self))
        } else {
            canonical(world)
        }
    }
    pub fn event_digest(&mut self, events: &[Value]) -> String {
        hash(self.events.encode(events))
    }
}

fn canonical_inner(v: &Value, logs: Option<&mut FrameEncoder>) -> Vec<u8> {
    fn sorted(v: &Value, out: &mut Vec<u8>, mut logs: Option<&mut FrameEncoder>) {
        match v {
            Value::Object(map) => {
                out.push(b'{');
                let mut entries: Vec<_> = map.iter().collect();
                // Most world keys are ASCII. Preserve ECMAScript ordering for
                // Unicode names without repeated map lookups on the hot path.
                if entries.iter().all(|(key, _)| key.is_ascii()) {
                    entries.sort_unstable_by(|a, b| a.0.cmp(b.0));
                } else {
                    entries.sort_unstable_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
                }
                for (i, (k, value)) in entries.into_iter().enumerate() {
                    if i != 0 {
                        out.push(b',')
                    }
                    k.serialize(&mut serde_json::Serializer::with_formatter(
                        &mut *out, Numbers,
                    ))
                    .unwrap();
                    out.push(b':');
                    match (logs.as_deref_mut(), k.as_str(), value.as_array()) {
                        (Some(cache), "events", Some(rows)) => out.extend_from_slice(cache.events.encode(rows)),
                        (Some(cache), "actions", Some(rows)) => out.extend_from_slice(cache.actions.encode(rows)),
                        _ => sorted(value, out, None),
                    }
                }
                out.push(b'}')
            }
            Value::Array(list) => {
                out.push(b'[');
                for (i, v) in list.iter().enumerate() {
                    if i != 0 {
                        out.push(b',')
                    }
                    sorted(v, out, None)
                }
                out.push(b']')
            }
            _ => v
                .serialize(&mut serde_json::Serializer::with_formatter(out, Numbers))
                .unwrap(),
        }
    }
    let mut out = Vec::new();
    sorted(v, &mut out, logs);
    out
}

fn origin_error(headers: &HeaderMap) -> Option<&'static str> {
    let Some(host) = headers.get(header::HOST).and_then(|h| h.to_str().ok()) else {
        return Some("invalid_host");
    };
    if host.is_empty()
        || host.contains(['\\', '/', '?', '#', '@', '%', ',', ' '])
        || headers.get_all(header::HOST).iter().count() != 1
    {
        return Some("invalid_host");
    }
    let Ok(target) = Url::parse(&format!("http://{host}")) else {
        return Some("invalid_host");
    };
    let Some(name) = target.host_str() else {
        return Some("invalid_host");
    };
    let name = name.trim_matches(['[', ']']);
    if name != "localhost"
        && name.parse::<IpAddr>().is_err()
        && !env_or("BOX_ALLOWED_HOSTS", "")
            .split(',')
            .any(|v| v.trim().eq_ignore_ascii_case(name))
    {
        return Some("invalid_host");
    }
    let value = headers.get(header::ORIGIN)?;
    if headers.get_all(header::ORIGIN).iter().count() != 1 {
        return Some("invalid_origin");
    }
    let Ok(value) = value.to_str() else {
        return Some("invalid_origin");
    };
    let Ok(from) = Url::parse(value) else {
        return Some("invalid_origin");
    };
    (!(matches!(from.scheme(), "http" | "https")
        && from.origin().ascii_serialization() == value
        && Url::parse(&format!("{}://{}", from.scheme(), host))
            .is_ok_and(|url| url.origin() == from.origin())))
    .then_some("invalid_origin")
}
pub async fn check_origin(req: Request, next: Next) -> Response {
    guard_origin(req, next, None).await
}

// The public World supervisor historically returned one code for both
// checks. Console and Scene clients expect the more specific reason.
pub async fn check_world_origin(req: Request, next: Next) -> Response {
    guard_origin(req, next, Some("invalid_host_or_origin")).await
}

async fn guard_origin(req: Request, next: Next, public_error: Option<&'static str>) -> Response {
    let mut response = if let Some(e) = origin_error(req.headers()) {
        err(403, public_error.unwrap_or(e)).into_response()
    } else {
        next.run(req).await
    };
    let h = response.headers_mut();
    h.entry(header::CACHE_CONTROL)
        .or_insert("no-store".parse().unwrap());
    h.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    response
}

#[derive(Clone)]
pub struct Pool {
    slots: Arc<Semaphore>,
    io: Option<Arc<Semaphore>>,
}
struct ComputeSlot {
    current: std::cell::Cell<Option<tokio::sync::OwnedSemaphorePermit>>,
    io: Arc<Semaphore>,
}

tokio::task_local! {
    static COMPUTE_SLOT: ComputeSlot;
}

// This scope exists only inside spawn_blocking. Keep the session lock for the
// entire commit but let another world compute while this thread waits for disk.
// The extra I/O permit bounds both outstanding flushes and threads waiting to
// resume. Saturation falls back to the normal synchronous commit.
pub fn journal_io<T>(operation: impl FnOnce() -> T) -> T {
    let loan = COMPUTE_SLOT
        .try_with(|slot| {
            let io = slot.io.clone().try_acquire_owned().ok()?;
            let active = slot.current.take()?;
            Some((active.semaphore().clone(), io))
        })
        .ok()
        .flatten();
    let result = operation();
    if let Some((slots, _io)) = loan {
        let active = slots.clone().try_acquire_owned().unwrap_or_else(|_| {
            tokio::runtime::Handle::current()
                .block_on(slots.acquire_owned())
                .expect("worker pool remains open")
        });
        COMPUTE_SLOT.with(|slot| slot.current.set(Some(active)));
    }
    result
}

impl Pool {
    pub fn new(n: usize) -> Self {
        Self {
            slots: Arc::new(Semaphore::new(n)),
            io: None,
        }
    }
    pub fn with_journal_io(mut self, extra: usize) -> Self {
        self.io = Some(Arc::new(Semaphore::new(extra)));
        self
    }
    // The blocking task owns its permit even if the client disconnects.
    pub async fn run<T: Send + 'static>(
        &self,
        f: impl FnOnce() -> Api<T> + Send + 'static,
    ) -> Api<T> {
        let permit = self.slots.clone().acquire_owned().await.map_err(internal)?;
        let io = self.io.clone();
        tokio::task::spawn_blocking(move || {
            if let Some(io) = io {
                COMPUTE_SLOT.sync_scope(
                    ComputeSlot {
                        current: std::cell::Cell::new(Some(permit)),
                        io,
                    },
                    f,
                )
            } else {
                let _permit = permit;
                f()
            }
        })
        .await
        .map_err(internal)?
    }
}
pub async fn serve(
    name: &str,
    listener: tokio::net::TcpListener,
    app: axum::Router,
) -> anyhow::Result<()> {
    let addr = listener.local_addr()?;
    tracing::info!(%addr,"{name} listening");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown())
    .await?;
    Ok(())
}
pub async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! {_=term.recv()=>(),_=tokio::signal::ctrl_c()=>()}
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}
pub fn hex(raw: &[u8]) -> String {
    const DIGITS: &[u8] = b"0123456789abcdef";
    let mut result = String::with_capacity(raw.len() * 2);
    for b in raw {
        result.push(DIGITS[(b >> 4) as usize] as char);
        result.push(DIGITS[(b & 15) as usize] as char);
    }
    result
}
pub fn select(source: &Value, fields: &[&str]) -> Value {
    Value::Object(
        fields
            .iter()
            .filter_map(|&k| source.get(k).map(|v| (k.to_owned(), v.clone())))
            .collect(),
    )
}
pub fn extend(target: &mut Value, fields: Value) {
    if let (Some(map), Value::Object(values)) = (target.as_object_mut(), fields) {
        map.extend(values)
    }
}

// Resolve the configured parent (e.g. /var -> /private/var on macOS) but
// never follow a symlink for the database file itself.
pub fn database_path(file: &Path) -> std::io::Result<PathBuf> {
    let dir = file
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    Ok(dir
        .canonicalize()?
        .join(file.file_name().ok_or(std::io::ErrorKind::InvalidInput)?))
}

#[cfg(test)]
mod tests {
    #[test]
    fn cached_frames_are_byte_identical_on_append_update_truncation_and_replacement() {
        let mut enc = FrameEncoder::default();
        let mut world = json!({"sceneId":box_physics::GARDEN_MAZE_ID,
            "actions":[], "events":[], "metadata":{"events":[1],"actions":["nested"]}});
        for i in 0..18 {
            world["actions"].as_array_mut().unwrap().push(json!({"status":"pending","x":i,"id":"北门"}));
            world["events"].as_array_mut().unwrap().push(json!({"seq":i,"value":[1.23,true,null]}));
            assert_eq!(enc.encode(&world),canonical(&world));
            world["actions"][i / 2]["status"] = json!("completed");
            assert_eq!(enc.encode(&world),canonical(&world));
            assert_eq!(enc.event_digest(array(&world["events"])),hash(canonical(&world["events"])));
        }
        world["events"][3]["seq"] = json!(99);
        world["actions"].as_array_mut().unwrap().truncate(4);
        assert_eq!(enc.encode(&world),canonical(&world));
        world["events"] = json!([]);
        world["actions"] = json!([{"z":2,"a":1}]);
        assert_eq!(enc.encode(&world),canonical(&world));
        world["actions"] = json!([{"a":1,"z":2}]);
        assert_eq!(enc.encode(&world),canonical(&world));
    }

    use super::*;
    use std::sync::mpsc;
    use tokio::{sync::oneshot, time::timeout};

    #[tokio::test]
    async fn journal_wait_releases_one_compute_slot_and_takes_it_back() {
        let pool = Pool::new(1).with_journal_io(1);
        let first = pool.clone();
        let (started, waiting) = oneshot::channel();
        let (resume, paused) = mpsc::channel();
        let task = tokio::spawn(async move {
            let check = first.clone();
            first
                .run(move || {
                    journal_io(|| {
                        started.send(()).unwrap();
                        paused.recv_timeout(Duration::from_secs(10)).unwrap();
                    });
                    assert_eq!(check.slots.available_permits(), 0);
                    Ok(())
                })
                .await
        });
        waiting.await.unwrap();
        assert_eq!(pool.io.as_ref().unwrap().available_permits(), 0);
        let second = pool.clone();
        timeout(
            Duration::from_secs(3),
            pool.run(move || {
                // No extra I/O permits. This write must stay within the CPU limit.
                journal_io(|| assert_eq!(second.slots.available_permits(), 0));
                Ok(())
            }),
        )
        .await
        .unwrap()
        .unwrap();
        resume.send(()).unwrap();
        task.await.unwrap().unwrap();
        assert_eq!(pool.slots.available_permits(), 1);
        assert_eq!(pool.io.as_ref().unwrap().available_permits(), 1);
    }
}
