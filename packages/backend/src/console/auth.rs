//! The same scrypt format and persisted login records are shared with previous
//! installations. CPU and memory per login are bounded independently of HTTP.
use crate::common::*;
use axum::{
    body::Body,
    http::{header, HeaderMap, Method},
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{ErrorKind, Read},
    net::IpAddr,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

const COOKIE: &str = "threebox_console_session";
const WEEK: u64 = 7 * 24 * 60 * 60;
const MAX_LOGINS: usize = 1000;
fn derive(password: &str, salt: &str) -> String {
    let mut data = [0; 64];
    let params = scrypt::Params::new(14, 8, 1).expect("fixed scrypt parameters");
    scrypt::scrypt(password.as_bytes(), salt.as_bytes(), &params, &mut data)
        .expect("valid output length");
    hex(&data)
}
pub fn password() -> anyhow::Result<()> {
    let mut p = String::new();
    std::io::stdin().take(4099).read_to_string(&mut p)?;
    if p.ends_with('\n') {
        p.pop();
        if p.ends_with('\r') {
            p.pop();
        }
    }
    anyhow::ensure!(
        (12..=1024).contains(&p.encode_utf16().count()),
        "Password must be 12–1024 characters"
    );
    let salt = hex(&random::<16>());
    println!("scrypt:{salt}:{}", derive(&p, &salt));
    Ok(())
}
pub fn browser_write(h: &HeaderMap, glb: bool) -> bool {
    let media = h
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim();
    h.contains_key(header::ORIGIN)
        && h.get("sec-fetch-site").is_none_or(|v| v == "same-origin")
        && (media == "application/json" || glb && media.eq_ignore_ascii_case("model/gltf-binary"))
}
fn key(h: &HeaderMap) -> Option<String> {
    let mut all = h
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|raw| raw.to_str().ok())
        .flat_map(|s| s.split(';'))
        .map(str::trim)
        .filter_map(|item| item.strip_prefix(COOKIE)?.strip_prefix('='));
    let value = all.next()?;
    (all.next().is_none() && hex_id(value)).then(|| hash(value))
}
#[derive(Clone)]
pub struct Login {
    pub expires: u64,
    stop: CancellationToken,
}
impl Login {
    fn new(expires: u64) -> Self {
        Self {
            expires,
            stop: CancellationToken::new(),
        }
    }
    pub async fn end(self) {
        tokio::select! {_=self.stop.cancelled()=>(),_=tokio::time::sleep(Duration::from_millis(self.expires.saturating_sub(now())))=>()}
    }
}
#[derive(Clone)]
pub struct Auth(Arc<Access>);
struct Access {
    username: String,
    salt: String,
    expected: String,
    fingerprint: String,
    file: PathBuf,
    secure: bool,
    sessions: Mutex<HashMap<String, Login>>,
    attempts: Mutex<HashMap<IpAddr, Vec<u64>>>,
    writes: Pool,
    logins: Pool,
    queue: Arc<Semaphore>,
}
impl Auth {
    pub fn new(operator: &str) -> anyhow::Result<Self> {
        let username = env_or("BOX_CONSOLE_USERNAME", "");
        let password = env_or("BOX_CONSOLE_PASSWORD_HASH", "");
        let mut fields = password.split(':');
        let scheme = fields.next();
        let salt = fields.next().unwrap_or("");
        let expected = fields.next().unwrap_or("");
        let configured = !username.is_empty();
        if configured || !password.is_empty() {
            anyhow::ensure!(configured&&!operator.is_empty()&&scheme==Some("scrypt")&&fields.next().is_none()&&salt.len()==32&&expected.len()==128&&
                salt.bytes().chain(expected.bytes()).all(|c|c.is_ascii_digit()||(b'a'..=b'f').contains(&c)),
                "Console login requires BOX_CONSOLE_USERNAME, a valid BOX_CONSOLE_PASSWORD_HASH and BOX_RUNNER_OPERATOR_TOKEN");
        }
        let fingerprint = hash(encode(&[&username, &password, operator]));
        let dir = data_path("BOX_CONSOLE_DATA_DIR", ".3dbox/console");
        let file = dir.join("sessions.json");
        let mut sessions = HashMap::new();
        if configured {
            private_dir(&dir)?;
            match std::fs::read(&file) {
                Ok(raw) => {
                    let saved: Value = serde_json::from_slice(&raw)?;
                    if saved["fingerprint"] == fingerprint {
                        if let Some(map) = saved["sessions"].as_object() {
                            for (key, value) in map {
                                let expires = u(&value["expiresAt"]);
                                if hex_id(key)
                                    && value["username"] == username
                                    && expires > now()
                                    && sessions.len() < MAX_LOGINS
                                {
                                    sessions.insert(key.clone(), Login::new(expires));
                                }
                            }
                        }
                    }
                }
                Err(e) if e.kind() == ErrorKind::NotFound => (),
                Err(e) => return Err(e.into()),
            }
        }
        Ok(Self(Arc::new(Access {
            username,
            salt: salt.into(),
            expected: expected.into(),
            file,
            fingerprint,
            secure: env_or("BOX_CONSOLE_URL", "").starts_with("https://"),
            sessions: Mutex::new(sessions),
            attempts: Mutex::new(HashMap::new()),
            writes: Pool::new(1),
            logins: Pool::new(2),
            queue: Arc::new(Semaphore::new(16)),
        })))
    }
    fn cookie(&self, secret: &str, duration: u64) -> String {
        format!(
            "{COOKIE}={secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age={duration}{}",
            if self.0.secure { "; Secure" } else { "" }
        )
    }
    pub fn session(&self, h: &HeaderMap) -> Option<Login> {
        if h.get("sec-fetch-site").is_some_and(|v| v == "cross-site") {
            return None;
        }
        let k = key(h)?;
        self.0
            .sessions
            .lock()
            .unwrap()
            .get(&k)
            .filter(|v| v.expires > now())
            .cloned()
    }
    fn rate_limit(&self, ip: IpAddr) -> bool {
        let mut attempts = self.0.attempts.lock().unwrap();
        let time = now();
        if attempts.len() >= MAX_LOGINS && !attempts.contains_key(&ip) {
            if let Some(old) = attempts
                .iter()
                .min_by_key(|(_, a)| a.last())
                .map(|(ip, _)| *ip)
            {
                attempts.remove(&old);
            }
        }
        let tries = attempts.entry(ip).or_default();
        tries.retain(|&at| at + 300_000 > time);
        if tries.len() >= 10 {
            return true;
        }
        tries.push(time);
        false
    }
    // Serialize changes and durable writes, without blocking cookie validation.
    async fn update(&self, old: Option<String>, new: Option<(String, Login)>) -> Api<()> {
        let me = self.clone();
        self.0
            .writes
            .run(move || {
                let mut sessions = me.0.sessions.lock().unwrap().clone();
                let mut cancelled = Vec::new();
                let time = now();
                sessions.retain(|id, login| {
                    if login.expires <= time || old.as_ref() == Some(id) {
                        cancelled.push(login.stop.clone());
                        false
                    } else {
                        true
                    }
                });
                if let Some((id, login)) = new {
                    if sessions.len() >= MAX_LOGINS {
                        let first = sessions
                            .iter()
                            .min_by_key(|(_, v)| v.expires)
                            .unwrap()
                            .0
                            .clone();
                        cancelled.push(sessions.remove(&first).unwrap().stop);
                    }
                    sessions.insert(id, login);
                } else if cancelled.is_empty() {
                    return Ok(());
                }
                let users: serde_json::Map<_, _> = sessions
                    .iter()
                    .map(|(id, login)| {
                        (
                            id.clone(),
                            json!({"username":me.0.username,"expiresAt":login.expires}),
                        )
                    })
                    .collect();
                atomic_write(
                    &me.0.file,
                    &encode(&json!({"fingerprint":me.0.fingerprint,"sessions":users})),
                )
                .map_err(internal)?;
                *me.0.sessions.lock().unwrap() = sessions;
                for stream in cancelled {
                    stream.cancel()
                }
                Ok(())
            })
            .await
    }
    pub async fn handle(
        &self,
        path: &str,
        method: Method,
        h: &HeaderMap,
        body: Body,
        ip: IpAddr,
    ) -> Api {
        let configured = !self.0.username.is_empty();
        if path == "/auth/session" && method == Method::GET {
            let login = self.session(h);
            let mut result = json!({"configured":configured,"authenticated":login.is_some()});
            if let Some(login) = login {
                result["username"] = self.0.username.clone().into();
                result["expiresAt"] = login.expires.into()
            }
            return Ok(ok(&result));
        }
        if !matches!(path, "/auth/login" | "/auth/logout") || method != Method::POST {
            return Err(missing());
        }
        if !browser_write(h, false) {
            return Err(err(403, "invalid_origin"));
        }
        if !configured {
            return Err(err(503, "console_login_not_configured"));
        }
        let old = key(h);
        if path == "/auth/logout" {
            self.update(old, None).await?;
            let mut out = ok(&json!({"authenticated":false}));
            out.headers_mut()
                .insert(header::SET_COOKIE, self.cookie("", 0).parse().unwrap());
            return Ok(out);
        }
        if self.rate_limit(ip) {
            let mut out = response(429, &json!({"error":"login_rate_limited"}));
            out.headers_mut()
                .insert(header::RETRY_AFTER, "300".parse().unwrap());
            return Ok(out);
        }
        let _permit = self
            .0
            .queue
            .clone()
            .try_acquire_owned()
            .map_err(|_| err(429, "login_rate_limited"))?;
        let invalid = || bad("invalid_request");
        let input =
            parse(&read(body, 4096).await.map_err(|_| invalid())?).map_err(|_| invalid())?;
        let username = input["username"].as_str().ok_or_else(invalid)?;
        let password = input["password"]
            .as_str()
            .filter(|v| v.encode_utf16().count() <= 1024)
            .ok_or_else(invalid)?
            .to_string();
        let me = self.clone();
        let matches = self
            .0
            .logins
            .run(move || Ok(same(&derive(&password, &me.0.salt), &me.0.expected)))
            .await?;
        if !matches || username != self.0.username {
            return Err(err(401, "invalid_credentials"));
        }
        self.0.attempts.lock().unwrap().remove(&ip);
        let secret = hex(&random::<32>());
        let expires = now() + WEEK * 1000;
        self.update(old, Some((hash(&secret), Login::new(expires))))
            .await?;
        let mut out = ok(&json!({"authenticated":true,"username":username,"expiresAt":expires}));
        out.headers_mut().insert(
            header::SET_COOKIE,
            self.cookie(&secret, WEEK).parse().unwrap(),
        );
        Ok(out)
    }
}
