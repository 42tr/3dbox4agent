use super::*;
use crate::common::s;
use futures_util::{SinkExt, StreamExt};
use tokio::{net::TcpStream, sync::OwnedSemaphorePermit, time::timeout};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message as Frame},
    MaybeTlsStream, WebSocketStream,
};
use typed_observation_update::Observation;
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
const MAX_SAFE: u64 = (1 << 53) - 1;

fn malformed() -> Status {
    Status::failed_precondition("invalid_stream_or_revision")
}
fn gap() -> Status {
    Status::data_loss("invalid_event_history")
}
fn revision(v: &Value) -> Result<u64, Status> {
    v["revision"]
        .as_u64()
        .filter(|x| *x <= MAX_SAFE)
        .ok_or_else(malformed)
}
async fn receive(ws: &mut Socket, reason: &str) -> Result<Value, Status> {
    loop {
        match ws.next().await {
            Some(Ok(Frame::Text(t))) => return parse(t.as_bytes()).map_err(|_| malformed()),
            Some(Ok(Frame::Ping(_))) => {
                ws.flush().await.map_err(|_| Status::unavailable(reason))?
            }
            Some(Ok(Frame::Pong(_))) => (),
            _ => return Err(Status::unavailable(reason)),
        }
    }
}
pub(super) trait Update: Sized {
    fn new(value: Value, agent: bool, since: Option<u64>) -> Result<Self, Status>;
}
impl Update for ObservationUpdate {
    fn new(v: Value, _: bool, since: Option<u64>) -> Result<Self, Status> {
        let kind = match s(&v["type"]) {
            "ready" => 0,
            "observation" => 1,
            "status" => 2,
            _ => return Err(malformed()),
        };
        Ok(Self {
            kind,
            revision: revision(&v)?,
            status_revision: v["statusRevision"].as_u64().ok_or_else(malformed)?,
            running: v["running"].as_bool().ok_or_else(malformed)?,
            speed: v["speed"].as_u64().ok_or_else(malformed)? as u32,
            observation_json_utf8: if kind == 1 {
                encode(&v["observation"])
            } else {
                vec![]
            },
            revisions_since: since,
        })
    }
}
impl Update for TypedObservationUpdate {
    fn new(mut v: Value, agent: bool, since: Option<u64>) -> Result<Self, Status> {
        let observation = if v["type"] != "observation" {
            None
        } else if agent {
            Some(Observation::Agent(typed::agent(v["observation"].take())?))
        } else {
            Some(Observation::Coordinator(typed::coordinator(
                v["observation"].take(),
            )?))
        };
        let u = ObservationUpdate::new(v, agent, since)?;
        Ok(Self {
            kind: u.kind,
            revision: u.revision,
            status_revision: u.status_revision,
            running: u.running,
            speed: u.speed,
            revisions_since: since,
            observation,
        })
    }
}
fn event_item(
    event: &Value,
    through_seq: u64,
    revision: u64,
    last: &mut u64,
) -> Result<EventHistoryItem, Status> {
    let seq = event["seq"]
        .as_u64()
        .filter(|&v| v == *last + 1 && v <= MAX_SAFE)
        .ok_or_else(gap)?;
    *last = seq;
    Ok(EventHistoryItem {
        kind: 1,
        revision,
        through_seq,
        seq,
        event_json_utf8: encode(event),
        ..Default::default()
    })
}
impl Gateway {
    fn reserve(&self) -> Result<OwnedSemaphorePermit, Status> {
        self.slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| Status::resource_exhausted("stream_limit"))
    }
    async fn open(
        &self,
        c: &Credentials,
        session: &str,
        role: &str,
        after: Option<u64>,
    ) -> Result<(Socket, Value), Status> {
        let encoding = if role == "admin" {
            "events-v1"
        } else {
            "full-v1"
        };
        let url = self.url.replacen("http", "ws", 1) + "/stream";
        timeout(TIMEOUT,async{
            let config=WebSocketConfig::default().max_message_size(Some(MAX_REPLY)).max_frame_size(Some(MAX_REPLY))
                .read_buffer_size(16384).write_buffer_size(8192);
            let(mut socket,_)=connect_async_with_config(url,Some(config),true).await.map_err(|_|unavailable())?;
            let body=json!({"type":"subscribe","sessionId":session,"token":c.token,"afterRevision":after.map(|v|v as i64).unwrap_or(-1),"encoding":encoding});
            socket.send(Frame::Text(body.to_string().into())).await.map_err(|_|unavailable())?;
            let ready=receive(&mut socket,"observation_stream_closed").await.map_err(|_|malformed())?;
            if ready["type"]!="ready"||ready["role"]!=role||ready["encoding"]!=encoding{return Err(malformed())}
            Ok((socket,ready))
        }).await.map_err(|_|unavailable())?
    }
    // A dropped response drops both the upstream socket and the slot. There
    // is no per-stream task or unbounded intermediate queue.
    pub(super) async fn updates<U: Update + Send + 'static>(
        &self,
        c: Credentials,
        session: String,
        agent: Option<String>,
        after: Option<u64>,
    ) -> Rpc<Updates<U>> {
        if after.is_some_and(|v| v > MAX_SAFE) {
            return Err(Status::invalid_argument("invalid_revision"));
        }
        let permit = self.reserve()?;
        self.request(&c, observation(&session, agent.as_deref())?, None)
            .await?;
        let role = if agent.is_some() {
            "agent"
        } else {
            "coordinator"
        };
        let (mut socket, ready) = self.open(&c, &session, role, after).await?;
        let mut last = revision(&ready)?;
        if after.is_some_and(|v| v > last) {
            return Err(malformed());
        }
        Ok(Response::new(Box::pin(async_stream::try_stream! {
            let _permit=permit;
            yield U::new(ready,agent.is_some(),after.map(|v|last-v))?;
            loop{
                let v=receive(&mut socket,"observation_stream_closed").await?;
                let rev=revision(&v)?;
                if rev<last||v.get("world").is_some(){Err(malformed())?}
                if v["type"]=="observation"{
                    let obs=&v["observation"];
                    if !obs.is_object()||obs.get("world").is_some()||obs.get("agents").is_some()
                        ||agent.as_deref().is_some_and(|a|obs["self"]["id"]!=a){Err(malformed())?}
                }else if v["type"]!="status"{Err(malformed())?}
                last=rev;
                yield U::new(v,agent.is_some(),None)?;
            }
        })))
    }
    async fn page(
        &self,
        c: &Credentials,
        session: &str,
        after: u64,
        limit: u8,
    ) -> Result<Value, Status> {
        self.get(
            c,
            format!(
                "/event-journals/{}?after={after}&limit={limit}",
                id(session)?
            ),
        )
        .await
    }
    pub(super) async fn events(
        &self,
        r: Request<EventHistoryRequest>,
        live: bool,
    ) -> Rpc<Updates<EventHistoryItem>> {
        let (c, r) = unpack(r)?;
        let mut after = r.after_seq;
        if after > MAX_SAFE {
            return Err(Status::invalid_argument("invalid_cursor"));
        }
        let permit = self.reserve()?;
        let session = r.session_id;
        // Subscribe first, fixing a boundary before pagination. Any concurrent
        // appends will be delivered through the socket exactly once.
        let (ws, ready, mut first) = if live {
            self.page(&c, &session, 0, 1).await?;
            let (ws, ready) = self.open(&c, &session, "admin", None).await?;
            (Some(ws), ready, None)
        } else {
            let mut page = self.page(&c, &session, after, 100).await?;
            let events = page["events"].take();
            (None, page, Some(events))
        };
        let through = ready["eventCount"]
            .as_u64()
            .filter(|&v| v <= MAX_SAFE)
            .ok_or_else(gap)?;
        if after > through {
            return Err(Status::invalid_argument("invalid_cursor"));
        }
        let gateway = self.clone();
        Ok(Response::new(Box::pin(async_stream::try_stream! {
            let _permit=permit;
            yield EventHistoryItem{through_seq:through,active:live||ready["active"]==true,closed:ready["closed"]==true,partial_tail:ready["partialTail"]==true,..Default::default()};
            while after<through{
                let(events,next)=if let Some(entries)=first.take(){(entries,ready["nextAfter"].as_u64())}else{
                    let mut page=gateway.page(&c,&session,after,100).await?;
                    (page["events"].take(),page["nextAfter"].as_u64())
                };
                let start=after;
                for entry in events.as_array().ok_or_else(gap)?{
                    let revision=entry["revision"].as_u64().ok_or_else(gap)?;
                    yield event_item(&entry["event"],through,revision,&mut after)?;
                    if after==through{break}
                }
                if after==start||after<through&&next!=Some(after){Err(gap())?}
            }
            if let Some(mut socket)=ws{
                loop{
                    let v=receive(&mut socket,"event_stream_closed").await?;
                    if v["type"]!="events"{Err(gap())?}
                    let rev=revision(&v)?;
                    for event in v["events"].as_array().ok_or_else(gap)?{
                        if event["seq"].as_u64().is_some_and(|v|v<=through){continue}
                        yield event_item(event,through,rev,&mut after)?;
                    }
                }
            }
        })))
    }
}
