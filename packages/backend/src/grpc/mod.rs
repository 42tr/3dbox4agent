//! The optional loopback gRPC service is an adapter. All decisions about
//! capabilities, retries and mutations stay in World.
mod stream;
mod typed;
mod wire {
    include!(concat!(env!("OUT_DIR"), "/r#box.agent.v1.rs"));
}
use crate::common::{client, encode, env_or, parse, setting, shutdown, token_id};
use futures_util::Stream;
use serde_json::{json, Value};
use std::{pin::Pin, sync::Arc, time::Duration};
use tokio::sync::Semaphore;
use tonic::{Code, Request, Response, Status};
use wire::{
    agent_world_server::{AgentWorld, AgentWorldServer},
    *,
};

type Rpc<T> = Result<Response<T>, Status>;
type Updates<T> = Pin<Box<dyn Stream<Item = Result<T, Status>> + Send>>;
const MAX_REPLY: usize = 32 << 20;
const TIMEOUT: Duration = Duration::from_secs(5);
#[derive(Clone)]
struct Gateway {
    url: String,
    http: reqwest::Client,
    slots: Arc<Semaphore>,
}
struct Credentials {
    token: String,
    geometry: Option<u8>,
}
fn invalid() -> Status {
    Status::invalid_argument("invalid_request")
}
fn unavailable() -> Status {
    Status::unavailable("connection_error")
}
fn unpack<T>(r: Request<T>) -> Result<(Credentials, T), Status> {
    let meta = r.metadata();
    let mut auth = meta.get_all("authorization").iter();
    let token = auth
        .next()
        .and_then(|h| h.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .filter(|t| t.len() == 43 && token_id(t, 43) && auth.next().is_none())
        .ok_or_else(|| Status::unauthenticated("unauthorized"))?;
    let mut revisions = meta.get_all("x-3dbox-geometry-revision").iter();
    let geometry = if let Some(h) = revisions.next() {
        Some(
            h.to_str()
                .ok()
                .filter(|s| s.len() <= 2 && s.bytes().all(|v| v.is_ascii_digit()))
                .and_then(|v| v.parse::<u8>().ok())
                .filter(|v| *v <= 64 && revisions.next().is_none())
                .ok_or_else(|| Status::invalid_argument("invalid_geometry_revision"))?,
        )
    } else {
        None
    };
    Ok((
        Credentials {
            token: token.into(),
            geometry,
        },
        r.into_inner(),
    ))
}
fn id(value: &str) -> Result<String, Status> {
    if matches!(value, "" | "." | "..") {
        return Err(invalid());
    }
    Ok(url::form_urlencoded::byte_serialize(value.as_bytes())
        .collect::<String>()
        .replace('+', "%20"))
}
fn scoped(session: &str, agent: &str, route: &str) -> Result<String, Status> {
    Ok(format!(
        "/sessions/{}/agents/{}/{}",
        id(session)?,
        id(agent)?,
        route
    ))
}
fn coordinator(session: &str, route: &str) -> Result<String, Status> {
    Ok(format!("/sessions/{}/coordinator/{}", id(session)?, route))
}
fn observation(session: &str, agent: Option<&str>) -> Result<String, Status> {
    match agent {
        Some(agent) => Ok(format!(
            "/sessions/{}/observations/{}",
            id(session)?,
            id(agent)?
        )),
        None => coordinator(session, "observation"),
    }
}
fn json_result(data: Vec<u8>) -> Rpc<JsonResult> {
    Ok(Response::new(JsonResult { json_utf8: data }))
}
impl Gateway {
    async fn request(
        &self,
        c: &Credentials,
        path: String,
        input: Option<Value>,
    ) -> Result<Vec<u8>, Status> {
        let url = format!("{}{path}", self.url);
        let request = if let Some(body) = input {
            let mut r = self.http.post(url).json(&body);
            if let Some(revision) = c.geometry {
                r = r.header("x-3dbox-geometry-revision", revision.to_string())
            }
            r
        } else {
            self.http.get(url)
        };
        let mut reply = request
            .timeout(TIMEOUT)
            .bearer_auth(&c.token)
            .send()
            .await
            .map_err(|_| unavailable())?;
        let mut bytes = Vec::with_capacity(reply.content_length().unwrap_or(0).min(65536) as usize);
        while let Some(chunk) = reply.chunk().await.map_err(|_| unavailable())? {
            if bytes.len() + chunk.len() > MAX_REPLY {
                return Err(Status::resource_exhausted("response_too_large"));
            }
            bytes.extend_from_slice(&chunk)
        }
        if !reply.status().is_success() {
            let code = match reply.status().as_u16() {
                400 => Code::InvalidArgument,
                401 => Code::Unauthenticated,
                403 => Code::PermissionDenied,
                404 => Code::NotFound,
                409 => Code::FailedPrecondition,
                413 | 429 => Code::ResourceExhausted,
                _ => Code::Internal,
            };
            let error = parse(&bytes).unwrap_or_default();
            return Err(Status::new(
                code,
                error["error"].as_str().unwrap_or("http_error"),
            ));
        }
        Ok(bytes)
    }
    async fn get(&self, c: &Credentials, path: String) -> Result<Value, Status> {
        parse(&self.request(c, path, None).await?)
            .map_err(|_| Status::internal("invalid_world_observation"))
    }
    async fn post(&self, c: Credentials, path: String, input: Value) -> Rpc<JsonResult> {
        json_result(self.request(&c, path, Some(input)).await?)
    }
}
#[tonic::async_trait]
impl AgentWorld for Gateway {
    async fn observe_agent(&self, r: Request<AgentRef>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        json_result(
            self.request(&c, observation(&r.session_id, Some(&r.agent_id))?, None)
                .await?,
        )
    }
    async fn observe_coordinator(&self, r: Request<SessionRef>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        json_result(
            self.request(&c, observation(&r.session_id, None)?, None)
                .await?,
        )
    }
    async fn observe_agent_typed(&self, r: Request<AgentRef>) -> Rpc<AgentObservation> {
        let (c, r) = unpack(r)?;
        Ok(Response::new(typed::agent(
            self.get(&c, observation(&r.session_id, Some(&r.agent_id))?)
                .await?,
        )?))
    }
    async fn observe_coordinator_typed(
        &self,
        r: Request<SessionRef>,
    ) -> Rpc<CoordinatorObservation> {
        let (c, r) = unpack(r)?;
        Ok(Response::new(typed::coordinator(
            self.get(&c, observation(&r.session_id, None)?).await?,
        )?))
    }
    type StreamAgentObservationsStream = Updates<ObservationUpdate>;
    type StreamCoordinatorObservationsStream = Updates<ObservationUpdate>;
    type StreamAgentObservationsTypedStream = Updates<TypedObservationUpdate>;
    type StreamCoordinatorObservationsTypedStream = Updates<TypedObservationUpdate>;
    type StreamEventHistoryStream = Updates<EventHistoryItem>;
    type SubscribeEventsStream = Updates<EventHistoryItem>;
    async fn stream_agent_observations(
        &self,
        r: Request<AgentSubscription>,
    ) -> Rpc<Self::StreamAgentObservationsStream> {
        let (c, r) = unpack(r)?;
        self.updates(c, r.session_id, Some(r.agent_id), r.after_revision)
            .await
    }
    async fn stream_coordinator_observations(
        &self,
        r: Request<CoordinatorSubscription>,
    ) -> Rpc<Self::StreamCoordinatorObservationsStream> {
        let (c, r) = unpack(r)?;
        self.updates(c, r.session_id, None, r.after_revision).await
    }
    async fn stream_agent_observations_typed(
        &self,
        r: Request<AgentSubscription>,
    ) -> Rpc<Self::StreamAgentObservationsTypedStream> {
        let (c, r) = unpack(r)?;
        self.updates(c, r.session_id, Some(r.agent_id), r.after_revision)
            .await
    }
    async fn stream_coordinator_observations_typed(
        &self,
        r: Request<CoordinatorSubscription>,
    ) -> Rpc<Self::StreamCoordinatorObservationsTypedStream> {
        let (c, r) = unpack(r)?;
        self.updates(c, r.session_id, None, r.after_revision).await
    }
    async fn stream_event_history(
        &self,
        r: Request<EventHistoryRequest>,
    ) -> Rpc<Self::StreamEventHistoryStream> {
        self.events(r, false).await
    }
    async fn subscribe_events(
        &self,
        r: Request<EventHistoryRequest>,
    ) -> Rpc<Self::SubscribeEventsStream> {
        self.events(r, true).await
    }
    async fn lidar(&self, r: Request<LidarRequest>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        let mut p = json!({"count":r.count});
        if let Some(range) = r.max_range {
            if !range.is_finite() {
                return Err(invalid());
            }
            p["range"] = range.into()
        }
        self.post(c, scoped(&r.session_id, &r.agent_id, "lidar")?, p)
            .await
    }
    async fn submit_action(&self, r: Request<Action>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        let mut p = json!({"requestId":r.request_id,"type":r.r#type,"targetTick":r.target_tick,"expiresTick":r.expires_tick});
        if let Some(t) = r.target {
            if !t.x.is_finite() || !t.y.is_finite() {
                return Err(invalid());
            }
            p["target"] = json!({"x":t.x,"y":t.y})
        }
        if !r.task_id.is_empty() {
            p["taskId"] = r.task_id.into()
        }
        if !r.target_agent_id.is_empty() {
            p["targetAgentId"] = r.target_agent_id.into()
        }
        if let Some(v) = r.observed_tick {
            p["observedTick"] = v.into()
        }
        if let Some(v) = r.fault_generation {
            p["faultGeneration"] = v.into()
        }
        self.post(c, scoped(&r.session_id, &r.agent_id, "actions")?, p)
            .await
    }
    async fn cancel_action(&self, r: Request<Cancel>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        self.post(
            c,
            scoped(&r.session_id, &r.agent_id, "actions/cancel")?,
            json!({"requestId":r.request_id}),
        )
        .await
    }
    async fn send_message(&self, r: Request<Message>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        let mut p = json!({"to":r.recipient_id,"text":r.text});
        if !r.via.is_empty() {
            p["via"] = r.via.into()
        }
        if !r.request_id.is_empty() {
            p["requestId"] = r.request_id.into()
        }
        self.post(c, scoped(&r.session_id, &r.agent_id, "messages")?, p)
            .await
    }
    async fn assign(&self, r: Request<Assignment>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        self.post(c,coordinator(&r.session_id,"decisions")?,json!({"requestId":r.request_id,"taskId":r.task_id,"agentId":r.agent_id,"observedTick":r.observed_tick})).await
    }
    async fn report_sample(&self, r: Request<SampleReport>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        self.post(
            c,
            scoped(&r.session_id, &r.agent_id, "sample-reports")?,
            json!({"requestId":r.request_id,"taskId":r.task_id}),
        )
        .await
    }
    async fn report_scan(&self, r: Request<ScanReport>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        self.post(
            c,
            scoped(&r.session_id, &r.agent_id, "evidence")?,
            json!({"requestId":r.request_id,"scanRequestId":r.scan_request_id}),
        )
        .await
    }
    async fn read_memory(&self, r: Request<AgentRef>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        json_result(
            self.request(&c, scoped(&r.session_id, &r.agent_id, "memory")?, None)
                .await?,
        )
    }
    async fn write_memory(&self, r: Request<MemoryWrite>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        let value: Value = serde_json::from_slice(&r.value_json_utf8).map_err(|_| invalid())?;
        self.post(
            c,
            scoped(&r.session_id, &r.agent_id, "memory")?,
            json!({"value":value,"expectedRevision":r.expected_revision}),
        )
        .await
    }
    async fn revoke(&self, r: Request<Revocation>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        let mut p = json!({"requestId":r.request_id,"taskId":r.task_id,"agentId":r.agent_id,"assignmentId":r.assignment_id,"observedTick":r.observed_tick});
        if let Some(v) = r.require_blocked_since {
            p["requireBlockedSince"] = v.into()
        }
        self.post(c, coordinator(&r.session_id, "revocations")?, p)
            .await
    }
    async fn propose_survey(&self, r: Request<SurveyProposal>) -> Rpc<JsonResult> {
        let (c, r) = unpack(r)?;
        let t = r.target.ok_or_else(invalid)?;
        if !t.x.is_finite() || !t.y.is_finite() {
            return Err(invalid());
        }
        let mut p = json!({"requestId":r.request_id,"observedTick":r.observed_tick,
            "task":{"id":r.task_id,"name":r.name,"role":r.role,"target":[t.x,t.y],"duration":r.duration,"dependsOn":r.depends_on}});
        if let Some(v) = r.priority {
            p["task"]["priority"] = v.into()
        }
        if let Some(v) = r.deadline {
            p["task"]["deadline"] = v.into()
        }
        if let Some(v) = r.evidence_id {
            p["evidenceId"] = v.into()
        }
        if let Some(v) = r.sensor_evidence_id {
            p["sensorEvidenceId"] = v.into()
        }
        if let Some(v) = r.sample_report_id {
            p["sampleReportId"] = v.into()
        }
        self.post(c, coordinator(&r.session_id, "proposals")?, p)
            .await
    }
}

pub async fn start() -> anyhow::Result<()> {
    let mut port = setting("GRPC_PORT", 8788, 0, 65535)? as u16;
    let mut world = env_or("BOX_WORLD_URL", "http://127.0.0.1:8787");
    let mut args = std::env::args().skip(2);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" => {
                port = args
                    .next()
                    .ok_or_else(|| anyhow::anyhow!("missing gRPC port"))?
                    .parse()?
            }
            "--world-url" => {
                world = args
                    .next()
                    .ok_or_else(|| anyhow::anyhow!("missing world URL"))?
            }
            _ => anyhow::bail!("unknown gRPC argument"),
        }
    }
    let url = url::Url::parse(&world)?;
    anyhow::ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none()
            && url.port() != Some(0),
        "expected World origin"
    );
    let slots = Arc::new(Semaphore::new(setting("BOX_GRPC_STREAM_LIMIT", 32, 1, 32)?));
    let gateway = Gateway {
        url: url.origin().ascii_serialization(),
        http: client()?,
        slots,
    };
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    println!("local gRPC adapter listening on {}", listener.local_addr()?);
    let service = AgentWorldServer::new(gateway)
        .max_decoding_message_size(16384)
        .max_encoding_message_size(MAX_REPLY);
    let incoming = tonic::codegen::tokio_stream::wrappers::TcpListenerStream::new(listener);
    tonic::transport::Server::builder()
        .concurrency_limit_per_connection(64)
        .add_service(service)
        .serve_with_incoming_shutdown(incoming, shutdown())
        .await?;
    Ok(())
}
