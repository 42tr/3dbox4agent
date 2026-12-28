use super::{
    session::{Role, Session},
    World,
};
use crate::common::*;
use axum::{
    body::Bytes,
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::Uri,
    response::IntoResponse,
};
use prost::Message as _;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    sync::{mpsc, OwnedSemaphorePermit, Semaphore},
    time::{interval, timeout},
};
use tokio_util::sync::CancellationToken;
pub(crate) mod wire {
    include!(concat!(env!("OUT_DIR"), "/r#box.stream.v1.rs"));
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Encoding {
    Full,
    Delta,
    Protobuf(u32),
    Events,
}
impl Encoding {
    fn name(self) -> &'static str {
        match self {
            Self::Full => "full-v1",
            Self::Delta => "delta-v1",
            Self::Events => "events-v1",
            Self::Protobuf(1) => "protobuf-v1",
            Self::Protobuf(_) => "protobuf-v2",
        }
    }
    fn message(self, data: &Value) -> Message {
        match self {
            Self::Protobuf(v) => Message::Binary(protobuf(data, v).into()),
            _ => Message::Text(String::from_utf8(encode(data)).unwrap().into()),
        }
    }
}
fn protobuf(value: &Value, version: u32) -> Vec<u8> {
    fn count<'a>(v: &'a Value, freq: &mut HashMap<&'a str, usize>) {
        match v {
            Value::Array(list) => {
                for item in list {
                    count(item, freq)
                }
            }
            Value::Object(obj) => {
                for (key, item) in obj {
                    *freq.entry(key).or_default() += 1;
                    count(item, freq)
                }
            }
            _ => (),
        }
    }
    fn tree(v: &Value, keys: &HashMap<&str, u32>) -> wire::Value {
        use wire::{field::Key, value::Kind};
        let kind = match v {
            Value::Null => Kind::NullValue(true),
            Value::Bool(b) => Kind::BoolValue(*b),
            Value::Number(_) => Kind::NumberValue(n(v)),
            Value::String(s) => Kind::JsonString(String::from_utf8(encode(s)).unwrap()),
            Value::Array(list) => Kind::ListValue(wire::List {
                values: list.iter().map(|v| tree(v, keys)).collect(),
            }),
            Value::Object(obj) => Kind::ObjectValue(wire::Object {
                fields: obj
                    .iter()
                    .map(|(k, v)| {
                        let key = keys.get(k.as_str()).map_or_else(
                            || Key::JsonKey(String::from_utf8(encode(k)).unwrap()),
                            |i| Key::KeyIndex(*i),
                        );
                        wire::Field {
                            key: Some(key),
                            value: Some(tree(v, keys)),
                        }
                    })
                    .collect(),
            }),
        };
        wire::Value { kind: Some(kind) }
    }
    let mut indices = HashMap::new();
    let mut json_keys = vec![];
    if version == 2 {
        let mut freq = HashMap::new();
        count(value, &mut freq);
        let mut ranked: Vec<_> = freq
            .into_iter()
            .filter_map(|(k, n)| {
                let text = String::from_utf8(encode(k)).unwrap();
                let cost = 1 + prost::length_delimiter_len(text.len()) + text.len();
                let saving = (n * (cost - 2)).saturating_sub(cost);
                (saving > 0).then_some((saving, k, text))
            })
            .collect();
        ranked.sort_unstable_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| a.1.encode_utf16().cmp(b.1.encode_utf16()))
        });
        for (_, key, literal) in ranked.into_iter().take(127) {
            json_keys.push(literal);
            indices.insert(key, json_keys.len() as u32);
        }
    }
    wire::Envelope {
        version,
        payload: Some(tree(value, &indices)),
        json_keys,
    }
    .encode_to_vec()
}
fn wire_len(msg: &Message) -> usize {
    match msg {
        Message::Text(v) => v.len(),
        Message::Binary(v) => v.len(),
        _ => 0,
    }
}
type Queued = (Message, OwnedSemaphorePermit);
#[derive(Clone, Copy, PartialEq, Eq)]
enum CameraReuse {
    Disabled,
    AwaitingBase,
    Active,
}
pub struct Subscriber {
    pub role: Role,
    encoding: Encoding,
    last: i64,
    camera_reuse: CameraReuse,
    tx: mpsc::Sender<Queued>,
    buffer: Arc<Semaphore>,
    stop: CancellationToken,
}
impl Subscriber {
    pub fn revoke(&self) {
        self.stop.cancel()
    }
    pub fn alive(&self) -> bool {
        !self.stop.is_cancelled() && !self.tx.is_closed()
    }
    pub fn delta(&self) -> bool {
        self.role.global() && matches!(self.encoding, Encoding::Delta | Encoding::Protobuf(_))
    }
    fn send(&self, message: Message) -> bool {
        let len = wire_len(&message);
        if len <= 32 << 20 {
            // Large initial frames are permissible once. Further messages must
            // wait for a new subscription if the socket cannot keep up.
            if let Ok(permit) = self
                .buffer
                .clone()
                .try_acquire_many_owned(len.min(2 << 20) as u32)
            {
                if self.tx.try_send((message, permit)).is_ok() {
                    return true;
                }
            }
        }
        self.revoke();
        false
    }
}
fn measure(session: &mut Session, role: &Role, len: usize) {
    let v = &mut session.transport[role.name()];
    v["streamMessages"] = (u(&v["streamMessages"]) + 1).into();
    v["streamPayloadBytes"] = (u(&v["streamPayloadBytes"]) + len as u64).into()
}
fn observation(session: &Session, role: &Role) -> Api<Value> {
    let mut v = session.meta();
    v["type"] = "observation".into();
    v["observation"] = session.observation(role, false)?;
    Ok(v)
}
#[derive(Clone, Eq, PartialEq, Hash)]
enum Payload {
    Status,
    Frame,
    Delta,
    DeltaReuseCameras,
    Events,
    Scoped(Role),
}
// JSON subscribers share encoded history frames even across full and delta
// subscriptions. Only Protobuf needs a structured copy of the frame.
fn payload(
    session: &Session,
    kind: &Payload,
    last_events: usize,
    patch: Option<&Value>,
) -> Api<Value> {
    let mut metadata = session.meta();
    match kind {
        Payload::Status => metadata["type"] = "status".into(),
        Payload::Events => {
            return Ok(json!({
                "type":"events", "revision":session.revision,
                "events":&array(&session.world["events"])[last_events..]
            }));
        }
        Payload::Frame => {
            metadata["type"] = "frame".into();
            metadata["world"] = session.world.clone();
            metadata["cameraFrames"] = session.cameras.clone();
        }
        Payload::Delta | Payload::DeltaReuseCameras => {
            metadata["type"] = "delta".into();
            metadata["baseRevision"] = (session.revision - 1).into();
            metadata["patch"] = patch.expect("selected delta").clone();
            if *kind == Payload::DeltaReuseCameras {
                metadata["cameraFramesUnchanged"] = true.into();
            } else {
                metadata["cameraFrames"] = session.cameras.clone();
            }
        }
        Payload::Scoped(role) => return observation(session, role),
    }
    Ok(metadata)
}
pub fn publish(session: &mut Session, status: bool, old_events: usize, patch: Option<&Value>) {
    if session.subscribers.is_empty() {
        return;
    }
    let mut subs = std::mem::take(&mut session.subscribers);
    let mut cache = HashMap::<(Payload, Encoding), Message>::new();
    let mut json = HashMap::<Payload, Value>::new();
    let previous_revision = session.revision as i64 - 1;
    let can_use_patch = |sub: &Subscriber| sub.delta() && sub.last == previous_revision;
    let encoded_patch = patch
        .filter(|_| !status && subs.iter().any(can_use_patch))
        .map(encode)
        .filter(|bytes| bytes.len() + 24 < session.frames.back().unwrap().world.len());
    // Compare once for the entire fan-out. No reference to evicted history:
    // an absent base or an empty camera set always sends explicit frames.
    let same_cameras = encoded_patch.is_some()
        && subs
            .iter()
            .any(|sub| sub.camera_reuse == CameraReuse::Active)
        && session.cameras.as_object().is_some_and(|c| !c.is_empty())
        && session.frames.iter().rev().nth(1).is_some_and(|previous| {
            previous.revision + 1 == session.revision
                && previous.cameras == session.frames.back().unwrap().cameras
        });
    subs.retain_mut(|sub| {
        if !sub.alive() {
            return false;
        }
        let kind = if sub.encoding == Encoding::Events {
            if session.failure.is_some() {
                sub.revoke();
                return false;
            }
            if status || array(&session.world["events"]).len() <= old_events {
                return true;
            }
            Payload::Events
        } else if status {
            Payload::Status
        } else if !sub.role.global() {
            Payload::Scoped(sub.role.clone())
        } else if encoded_patch.is_some() && can_use_patch(sub) {
            if same_cameras && sub.camera_reuse == CameraReuse::Active {
                Payload::DeltaReuseCameras
            } else {
                Payload::Delta
            }
        } else {
            Payload::Frame
        };
        let encoding = match sub.encoding {
            Encoding::Protobuf(version) => Encoding::Protobuf(version),
            _ => Encoding::Full, // All text messages use the same JSON encoding.
        };
        let key = (kind.clone(), encoding);
        let message = match cache.entry(key) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let msg = if encoding == Encoding::Full
                    && matches!(kind, Payload::Frame | Payload::Delta)
                {
                    let mut meta = session.meta();
                    let delta = if kind == Payload::Delta {
                        meta["type"] = "delta".into();
                        meta["baseRevision"] = (session.revision - 1).into();
                        encoded_patch.as_deref()
                    } else {
                        meta["type"] = "frame".into();
                        None
                    };
                    let bytes = session.frames.back().unwrap().envelope(&meta, delta);
                    Message::Text(String::from_utf8(bytes).expect("JSON envelope").into())
                } else {
                    if !json.contains_key(&kind) {
                        let Ok(data) = payload(session, &kind, old_events, patch) else {
                            sub.revoke();
                            return false;
                        };
                        json.insert(kind.clone(), data);
                    }
                    encoding.message(&json[&kind])
                };
                entry.insert(msg)
            }
        };
        if !sub.send(message.clone()) {
            return false;
        }
        if matches!(kind, Payload::Scoped(_)) {
            measure(session, &sub.role, wire_len(message));
        }
        if !status {
            sub.last = session.revision as i64;
            if sub.camera_reuse == CameraReuse::AwaitingBase {
                sub.camera_reuse = CameraReuse::Active;
            }
        }
        true
    });
    session.subscribers = subs;
}
fn subscribe(
    session: &mut Session,
    input: &Value,
    stop: CancellationToken,
) -> Api<mpsc::Receiver<Queued>> {
    let role = session
        .credentials
        .get(&hash(s(&input["token"])))
        .cloned()
        .ok_or_else(auth_error)?;
    let last = input["afterRevision"]
        .as_i64()
        .filter(|&rev| rev >= -1 && rev <= session.revision as i64)
        .ok_or_else(auth_error)?;
    let encoding = match s(&input["encoding"]) {
        "protobuf-v1" => Encoding::Protobuf(1),
        "protobuf-v2" => Encoding::Protobuf(2),
        "delta-v1" if role.global() => Encoding::Delta,
        "events-v1"
            if role == Role::Admin && session.journal.is_some() && session.failure.is_none() =>
        {
            Encoding::Events
        }
        "events-v1" => return Err(auth_error()),
        _ => Encoding::Full,
    };
    session.subscribers.retain(Subscriber::alive);
    if session.subscribers.len() >= 64 {
        return Err(err(429, "stream_limit"));
    }
    let (tx, rx) = mpsc::channel(128);
    // A declared afterRevision does not guarantee that a reconnecting client
    // still holds derived camera data. Send it once on every new socket.
    let reuse =
        role.global() && encoding == Encoding::Protobuf(2) && input["reuseCameraFrames"] == true;
    let sub = Subscriber {
        role: role.clone(),
        encoding,
        last,
        camera_reuse: if reuse {
            CameraReuse::AwaitingBase
        } else {
            CameraReuse::Disabled
        },
        tx,
        stop,
        buffer: Arc::new(Semaphore::new(2 << 20)),
    };
    let mut ready = session.meta();
    extend(
        &mut ready,
        json!({"type":"ready","role":role.name(),"encoding":encoding.name(),"oldestRevision":session.frames[0].revision}),
    );
    if encoding == Encoding::Events {
        ready["eventCount"] = session.journal.as_ref().unwrap().info()["eventCount"].clone()
    }
    if reuse {
        ready["reuseCameraFrames"] = true.into();
    }
    sub.send(encoding.message(&ready));
    if !role.global() {
        let msg = encoding.message(&observation(session, &role)?);
        let len = wire_len(&msg);
        if sub.send(msg) {
            measure(session, &role, len)
        }
    }
    session.subscribers.push(sub);
    session.last_activity = Instant::now();
    Ok(rx)
}
pub async fn upgrade(State(world): State<World>, uri: Uri, ws: WebSocketUpgrade) -> Api {
    if uri.query().is_some() {
        return Err(missing());
    }
    let permit = world
        .0
        .sockets
        .clone()
        .try_acquire_owned()
        .map_err(|_| err(429, "stream_limit"))?;
    Ok(ws
        .max_message_size(8192)
        .max_frame_size(8192)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            handle(world, socket).await
        })
        .into_response())
}
async fn close(socket: &mut WebSocket, reason: &'static str) {
    let _ = timeout(
        Duration::from_secs(1),
        socket.send(Message::Close(Some(CloseFrame {
            code: 1008,
            reason: reason.into(),
        }))),
    )
    .await;
}
async fn handle(world: World, mut socket: WebSocket) {
    let Ok(Some(Ok(Message::Text(raw)))) = timeout(Duration::from_secs(5), socket.recv()).await
    else {
        return close(&mut socket, "authentication timeout").await;
    };
    let Ok(msg) = parse(raw.as_bytes()) else {
        return close(&mut socket, "invalid message").await;
    };
    if msg["type"] != "subscribe" || s(&msg["token"]).len() != 43 || !token_id(s(&msg["token"]), 43)
    {
        return close(&mut socket, "invalid subscription").await;
    }
    let stop = CancellationToken::new();
    let signal = stop.clone();
    let id = s(&msg["sessionId"]).to_string();
    let Ok(mut rx) = world
        .access(&id, move |session| subscribe(session, &msg, signal))
        .await
    else {
        return close(&mut socket, "unauthorized or journal unavailable").await;
    };
    drop(world);
    let mut timer = interval(Duration::from_secs(20));
    timer.tick().await;
    let mut live = true;
    loop {
        tokio::select! {
            biased;
            _=stop.cancelled()=>return close(&mut socket,"credential revoked").await,
            inbound=socket.recv()=>match inbound{
                Some(Ok(Message::Pong(_)))=>live=true,
                Some(Ok(Message::Ping(_)))=>(),
                Some(Ok(Message::Close(_)))|None|Some(Err(_))=>return,
                _=>return close(&mut socket,"invalid message").await,
            },
            _=timer.tick()=>{
                if !live{return}live=false;
                if !matches!(timeout(Duration::from_secs(3),socket.send(Message::Ping(Bytes::new()))).await,Ok(Ok(()))){return}
            }
            item=rx.recv()=>{
                let Some((msg,_permit))=item else{return};
                tokio::select!{
                    biased;
                    _=stop.cancelled()=>return,
                    sent=timeout(Duration::from_secs(5),socket.send(msg))=>if !matches!(sent,Ok(Ok(()))){return},
                }
            }
        }
    }
}
