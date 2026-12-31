mod auth;
mod demo;
mod deployment;
mod pages;
mod photo_modeling;
use crate::common::*;
pub use auth::password;
use auth::{browser_write, Auth, Login};
use axum::{
    body::{Body, HttpBody},
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderMap, Method, StatusCode},
    middleware,
    response::Response,
    Router,
};
use futures_util::StreamExt;
use hyper_util::rt::TokioIo;
use regex::RegexSet;
use reqwest::Client;
use std::{
    net::SocketAddr,
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::{sync::Semaphore, time::timeout};
use tower::ServiceExt;

struct Console {
    client: Client,
    sessions: Option<Router>,
    world: String,
    control: String,
    scene: String,
    operator: String,
    scene_token: String,
    auth: Auth,
    pages: pages::Pages,
    demo: demo::Demo,
    photo_modeling: photo_modeling::PhotoModeling,
    streams: Arc<Semaphore>,
}
// Only these management routes may borrow the operator credential. Public
// World and MCP calls must supply their own bearer token.
static MANAGEMENT: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
    r"^/runs/v1/invitations(?:/[a-f0-9-]{36}(?:/resume)?)?$",
    r"^/runs/v1/prompt-runs/[a-f0-9-]{36}$",
    r"^/evaluations/v1/assignments/[a-f0-9]{64}$",
    r"^/runs/v1/(?:integrations(?:/[a-zA-Z0-9-]+)?|runs(?:/[a-zA-Z0-9-]+(?:/(?:report|observer|events(?:/stream)?|commands/(?:pause_run|resume_run|cancel_run)))?)?)$",
    r"^/runners/v1/(?:runners(?:/[a-zA-Z0-9-]+)?|runs(?:/[a-zA-Z0-9-]+(?:/(?:report|scene|observer|cancel|restock|restock-comparison))?)?)$",
    r"^/leaderboard/v1/(?:suites|candidates|batches(?:/[a-zA-Z0-9-]+)?|trials/[a-zA-Z0-9-]+/retry)$",
    r"^/evaluations/v1/(?:access|preflight|(?:calibrations|releases)(?:/[a-zA-Z0-9-]+)?|runs/[a-zA-Z0-9-]+/evidence)$",
    r"^/runtime/v1/runs(?:/(?:prune|[a-f0-9-]{36}(?:/commands/(?:pause|resume|cancel))?))?$",
    r"^/training/v1/(?:courses(?:/custom-[a-f0-9-]{32,40}(?:/versions)?)?|course-validation|leaderboard|storage|sessions|attempts(?:/(?:batch-export|batch-delete|[a-f0-9-]{36}(?:/(?:report|resume))?))?)$",
]).unwrap()
});
fn selected(h: &HeaderMap, names: &[&'static str]) -> HeaderMap {
    let mut out = HeaderMap::new();
    for &name in names {
        if let Some(v) = h.get(name) {
            out.insert(name, v.clone());
        }
    }
    out
}
enum Upstream<'a> {
    Http(&'a Client),
    Sessions(&'a Router),
}

async fn forward(
    app: &Console,
    req: Request,
    target: &str,
    login: Option<Login>,
    scene: bool,
) -> Api {
    let (origin, token) = if scene {
        (&app.scene, &app.scene_token)
    } else {
        (&app.control, &app.operator)
    };
    let credential = login.as_ref().map(|_| token.as_str());
    // The browser uses /control/sessions and SDK clients also use /sessions.
    // After removing the optional prefix, both are public World routes.
    // Never apply this shortcut to requests using a management credential.
    let path = target.split('?').next().unwrap_or_default();
    let upstream = match (app.sessions.as_ref(), path) {
        (Some(router), path)
            if !scene
                && login.is_none()
                && (path == "/sessions" || path.starts_with("/sessions/")) =>
        {
            Upstream::Sessions(router)
        }
        _ => Upstream::Http(&app.client),
    };
    proxy(upstream, origin, req, target, !scene, credential, login).await
}

// Support direct local World previews. No Console credentials or management
// routes are available through this compatibility endpoint.
pub(crate) struct Preview {
    http: Client,
    control: String,
}
impl Preview {
    pub fn new() -> anyhow::Result<Self> {
        Ok(Self {
            http: client()?,
            control: origin("BOX_CONTROL_URL", "http://127.0.0.1:8789")?,
        })
    }
    pub async fn handle(&self, req: Request) -> Api {
        let uri = req.uri().clone();
        if matches!(*req.method(), Method::GET | Method::HEAD) {
            let index = data_path("BOX_CONSOLE_HTML", "packages/console/dist/index.html");
            if uri.path() == "/" {
                return pages::plain_index(&index, req.headers()).await;
            }
            if let Some(name) = uri.path().strip_prefix("/lunar/") {
                return pages::lunar_asset(&index, name, req.headers()).await;
            }
        }
        let target = uri
            .path_and_query()
            .and_then(|v| v.as_str().strip_prefix("/control"))
            .ok_or_else(missing)?;
        proxy(
            Upstream::Http(&self.http),
            &self.control,
            req,
            target,
            false,
            None,
            None,
        )
        .await
    }
}

fn response_headers(headers: &HeaderMap) -> HeaderMap {
    selected(
        headers,
        &[
            "etag",
            "content-type",
            "content-length",
            "cache-control",
            "content-disposition",
            "x-content-type-options",
            "mcp-session-id",
            "www-authenticate",
            "x-accel-buffering",
            "mcp-protocol-version",
            "retry-after",
            "x-camera-agent",
            "x-camera-tick",
            "x-camera-revision",
        ],
    )
}

async fn proxy(
    upstream: Upstream<'_>,
    origin: &str,
    req: Request,
    target: &str,
    preserve_origin: bool,
    credential: Option<&str>,
    login: Option<Login>,
) -> Api {
    let (parts, body) = req.into_parts();
    let mut headers = selected(
        &parts.headers,
        &[
            "x-3dbox-geometry-revision",
            "x-3dbox-creation-replay-only",
            "if-match",
            "content-type",
            "content-length",
            "accept",
            "mcp-session-id",
            "mcp-protocol-version",
            "last-event-id",
            "mcp-method",
            "mcp-name",
        ],
    );
    if preserve_origin {
        headers.extend(selected(&parts.headers, &["host", "origin"]))
    }
    if let Some(token) = credential {
        if token.is_empty() {
            return Err(err(503, "scene_service_unconfigured"));
        }
        let mut value: axum::http::HeaderValue =
            format!("Bearer {token}").parse().map_err(internal)?;
        value.set_sensitive(true);
        headers.insert(header::AUTHORIZATION, value);
    } else if let Some(v) = parts.headers.get(header::AUTHORIZATION) {
        if parts.headers.get_all(header::AUTHORIZATION).iter().count() != 1 {
            return Err(auth_error());
        }
        headers.insert(header::AUTHORIZATION, v.clone());
    }
    let url = url::Url::parse(&format!("{origin}{target}")).map_err(|_| missing())?;
    if url.origin().ascii_serialization() != origin
        || url.path() != target.split('?').next().unwrap_or("")
    {
        return Err(missing());
    }
    let unreachable = || err(502, "control_unreachable");
    let client = match upstream {
        Upstream::Sessions(router) => {
            // Rebuild from the same allowlisted headers as the HTTP proxy.
            // Cookies and request extensions must never cross this boundary.
            let mut request = Request::new(body);
            *request.method_mut() = parts.method;
            *request.uri_mut() = target.parse().map_err(|_| missing())?;
            *request.headers_mut() = headers;
            let mut response = timeout(Duration::from_secs(35), router.clone().oneshot(request))
                .await
                .map_err(|_| unreachable())?
                .expect("Axum Router is infallible");
            *response.headers_mut() = response_headers(response.headers());
            return Ok(response);
        }
        Upstream::Http(client) => client,
    };
    let mut builder = client.request(parts.method, url).headers(headers);
    if !body.is_end_stream() {
        builder = builder.body(reqwest::Body::wrap_stream(body.into_data_stream()))
    }
    let response = timeout(Duration::from_secs(35), builder.send())
        .await
        .map_err(|_| unreachable())?
        .map_err(|_| unreachable())?;
    let status = response.status();
    let response_headers = response_headers(response.headers());
    let stream = response.bytes_stream();
    let body = if let Some(login) = login {
        Body::from_stream(stream.take_until(login.end()))
    } else {
        Body::from_stream(stream)
    };
    let mut out = Response::new(body);
    *out.status_mut() = status;
    *out.headers_mut() = response_headers;
    Ok(out)
}

async fn websocket(app: &Console, mut req: Request) -> Api {
    let permit = app
        .streams
        .clone()
        .try_acquire_owned()
        .map_err(|_| err(429, "stream_limit"))?;
    let incoming = hyper::upgrade::on(&mut req);
    let headers = selected(
        req.headers(),
        &[
            "host",
            "origin",
            "connection",
            "upgrade",
            "sec-websocket-key",
            "sec-websocket-version",
            "sec-websocket-protocol",
            "sec-websocket-extensions",
        ],
    );
    let upstream = app
        .client
        .get(format!("{}/stream", app.world))
        .headers(headers)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|_| err(502, "world_unreachable"))?;
    if upstream.status() != StatusCode::SWITCHING_PROTOCOLS {
        return Err(err(502, "stream_unavailable"));
    }
    let headers = selected(
        upstream.headers(),
        &[
            "connection",
            "upgrade",
            "sec-websocket-accept",
            "sec-websocket-protocol",
            "sec-websocket-extensions",
        ],
    );
    let mut peer = upstream.upgrade().await.map_err(internal)?;
    tokio::spawn(async move {
        let _permit = permit;
        if let Ok(socket) = incoming.await {
            let mut socket = TokioIo::new(socket);
            let _ = tokio::io::copy_bidirectional(&mut socket, &mut peer).await;
        }
    });
    let mut out = Response::new(Body::empty());
    *out.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    *out.headers_mut() = headers;
    Ok(out)
}
async fn handle(
    State(app): State<Arc<Console>>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    req: Request,
) -> Api {
    let uri = req.uri().clone();
    let path = uri.path();
    let resource = uri.path_and_query().map_or("/", |p| p.as_str());
    let method = req.method();
    let read = matches!(method, &Method::GET | &Method::HEAD);
    let h = req.headers();
    if read {
        if let Some(name) = path.strip_prefix("/lunar/") {
            return app.pages.asset(name, h).await;
        }
        match path {
            "/login" => return Ok(pages::login()),
            "/sdk/invitation.cjs" => return Ok(pages::client_download(
                include_str!("../../../control/src/invitation-client.js"), "attachment; filename=invitation.cjs")),
            "/sdk/invitation.py" => return Ok(pages::client_download(
                include_str!("../../../../sdk/python/box_agent/invitation.py"), "attachment; filename=invitation.py")),
            "/deployment" | "/deployment.json" => {
                return Ok(app.pages.deployment(path.ends_with(".json")))
            }
            "/" => return app.pages.index(h).await,
            "/stream"
                if method == Method::GET
                    && uri.query().is_none()
                    && h.contains_key(header::UPGRADE) =>
            {
                return websocket(&app, req).await
            }
            _ => (),
        }
    }
    if path.starts_with("/auth/") {
        let (parts, body) = req.into_parts();
        return app
            .auth
            .handle(path, parts.method, &parts.headers, body, remote.ip())
            .await;
    }
    let scene = path.starts_with("/scene-api/");
    if scene || path.starts_with("/console-api/") {
        let login = app
            .auth
            .session(h)
            .ok_or_else(|| err(401, "login_required"))?;
        let prefix = if scene { "/scene-api" } else { "/console-api" };
        let route = &path[prefix.len()..];
        let target = &resource[prefix.len()..];
        if !scene && target == "/photo-modeling" {
            if !read && !browser_write(h, false) {
                return Err(err(403, "invalid_origin"));
            }
            return app.photo_modeling.handle(&app.client, req, login).await;
        }
        if !scene && target == "/transport-demo" {
            if !read && !browser_write(h, false) {
                return Err(err(403, "invalid_origin"));
            }
            return app.demo.handle(method);
        }
        if (scene && !route.starts_with("/v1/")) || (!scene && !MANAGEMENT.is_match(route)) {
            return Err(missing());
        }
        let upload = scene && method == Method::POST && route == "/v1/assets";
        if !read && !browser_write(h, upload) {
            return Err(err(403, "invalid_origin"));
        }
        return forward(&app, req, target, Some(login), scene).await;
    }
    let target = if path == "/health" {
        format!("/world{resource}")
    } else {
        resource
            .strip_prefix("/control/")
            .map_or_else(|| resource.to_owned(), |p| format!("/{p}"))
    };
    forward(&app, req, &target, None, false).await
}
pub async fn start() -> anyhow::Result<()> {
    run(
        tokio::net::TcpListener::bind(address("CONSOLE", 8780)?).await?,
        None,
    )
    .await
}
pub async fn run(
    listener: tokio::net::TcpListener,
    sessions: Option<Router>,
) -> anyhow::Result<()> {
    let client = client()?;
    let world = origin("BOX_WORLD_URL", "http://127.0.0.1:8787")?;
    let control = origin("BOX_CONTROL_URL", "http://127.0.0.1:8789")?;
    let scene = origin("BOX_SCENE_URL", "http://127.0.0.1:8791")?;
    let operator = env_or("BOX_RUNNER_OPERATOR_TOKEN", "");
    let auth = Auth::new(&operator)?;
    let scene_token = env_or("BOX_SCENE_TOKEN", &operator);
    let demo = demo::Demo::new(client.clone(), control.clone(), operator.clone());
    let pages = tokio::task::spawn_blocking(pages::Pages::load).await??;
    let state = Arc::new(Console {
        client,
        sessions,
        world,
        control,
        scene,
        operator,
        auth,
        scene_token,
        pages,
        demo,
        photo_modeling: photo_modeling::PhotoModeling::new()?,
        streams: Arc::new(Semaphore::new(1024)),
    });
    let mut router = Router::new().fallback(handle).with_state(state);
    if let Some(gate) = deployment::Gate::configured() {
        router = router.layer(middleware::from_fn_with_state(gate, deployment::admission));
    }
    let router = router.layer(middleware::from_fn(check_origin));
    serve("console", listener, router).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

    #[tokio::test]
    async fn in_process_session_proxy_preserves_only_protocol_fields() {
        let router = Router::new().fallback(|request: Request| async move {
            assert_eq!(request.method(), Method::POST);
            assert_eq!(request.uri(), "/sessions/a/step?revision=2");
            let headers = request.headers();
            assert_eq!(headers[header::AUTHORIZATION], "Bearer device");
            assert_eq!(headers[header::ORIGIN], "http://localhost");
            assert_eq!(headers["x-3dbox-geometry-revision"], "2");
            assert!(!headers.contains_key(header::COOKIE));
            assert!(request.extensions().get::<u16>().is_none());
            let bytes = to_bytes(request.into_body(), 64).await.unwrap();
            assert_eq!(bytes, r#"{"count":1}"#);
            Response::builder()
                .status(StatusCode::TOO_MANY_REQUESTS)
                .header(header::RETRY_AFTER, "1")
                .header(header::SET_COOKIE, "ignored")
                .body(Body::from("busy"))
                .unwrap()
        });
        let req = Request::builder()
            .method(Method::POST)
            .header(header::COOKIE, "login=cookie")
            .header(header::AUTHORIZATION, "Bearer device")
            .header(header::ORIGIN, "http://localhost")
            .header("x-3dbox-geometry-revision", "2")
            .extension(42u16)
            .body(Body::from(r#"{"count":1}"#))
            .unwrap();
        let response = proxy(
            Upstream::Sessions(&router),
            "http://localhost",
            req,
            "/sessions/a/step?revision=2",
            true,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(response.headers()[header::RETRY_AFTER], "1");
        assert!(!response.headers().contains_key(header::SET_COOKIE));
        assert_eq!(to_bytes(response.into_body(), 16).await.unwrap(), "busy");
    }
}
