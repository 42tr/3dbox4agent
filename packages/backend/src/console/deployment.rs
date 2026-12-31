//! A short-lived, container-local admission gate. There is no HTTP method
//! that can set the flag. An interrupted updater cannot leave it set forever.
use axum::{
    extract::{Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

pub(super) struct Gate {
    path: PathBuf,
    writes: AtomicUsize,
}

impl Gate {
    pub(super) fn configured() -> Option<Arc<Self>> {
        let path = std::env::var_os("BOX_DEPLOYMENT_DRAIN_FILE")?;
        if path.is_empty() {
            return None;
        }
        Some(Arc::new(Self {
            path: path.into(),
            writes: AtomicUsize::new(0),
        }))
    }

    fn closed(&self) -> bool {
        std::fs::symlink_metadata(&self.path)
            .ok()
            .filter(|m| m.is_file())
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age < Duration::from_secs(120))
    }
}

struct Write<'a>(&'a AtomicUsize);

impl Drop for Write<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

pub(super) async fn admission(State(gate): State<Arc<Gate>>, req: Request, next: Next) -> Response {
    if !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS) {
        // Count before reading the flag. A writer that passed the check
        // must be visible to the final pre-switch health probe.
        gate.writes.fetch_add(1, Ordering::SeqCst);
        let _write = Write(&gate.writes);
        if gate.closed() {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                [
                    (header::RETRY_AFTER, "3"),
                    (header::CACHE_CONTROL, "no-store"),
                ],
                Json(
                    json!({"code":"deployment_draining","error":"deployment_draining",
                    "retryable":true,"retry_after_ms":3000}),
                ),
            )
                .into_response();
        }
        return next.run(req).await;
    }
    let probe = req.uri().path() == "/control/world/health";
    let mut response = next.run(req).await;
    if probe {
        let state = if !gate.closed() {
            "open"
        } else if gate.writes.load(Ordering::SeqCst) > 0 {
            "busy"
        } else {
            "drained"
        };
        response
            .headers_mut()
            .insert("x-3dbox-admission", HeaderValue::from_static(state));
    }
    response
}
