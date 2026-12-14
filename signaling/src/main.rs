use std::{collections::HashMap, env, sync::Arc, time::Duration};

use axum::{
    Router,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, StatusCode, header::ORIGIN},
    response::{IntoResponse, Response},
    routing::get,
};
use rand::distr::{Alphanumeric, SampleString};
use serde_json::{Value, json};
use tokio::{
    net::TcpListener,
    sync::{Mutex, mpsc},
    time::{self, Instant},
};

const VIEWER_LIMIT: usize = 10;
const ROOM_LIMIT: usize = 64;
const MAX_MESSAGE: usize = 64 * 1024;
type Outbox = mpsc::Sender<Value>;

struct Room {
    host: Outbox,
    viewers: HashMap<String, Outbox>,
}

#[derive(Clone, Default)]
struct Service {
    rooms: Arc<Mutex<HashMap<String, Room>>>,
    origins: Arc<Vec<String>>,
    lifetime: Arc<Mutex<LocalLifetime>>,
}

struct LocalLifetime {
    closing: bool,
    last_active: Instant,
}

impl Default for LocalLifetime {
    fn default() -> Self {
        Self {
            closing: false,
            last_active: Instant::now(),
        }
    }
}

enum Participant {
    Host,
    Viewer(String),
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let managed = env::args().any(|arg| arg == "--managed-local");
    let local_bind = "127.0.0.1:8787";
    let default_origins = "http://127.0.0.1:1420,app://dstream";
    let (bind, origins) = if managed {
        (local_bind.into(), default_origins.into())
    } else {
        (
            env::var("DSTREAM_BIND").unwrap_or_else(|_| local_bind.into()),
            env::var("DSTREAM_ALLOWED_ORIGINS").unwrap_or_else(|_| default_origins.into()),
        )
    };
    let service = Service {
        origins: Arc::new(
            origins
                .split(',')
                .map(|origin| origin.trim().to_owned())
                .collect(),
        ),
        ..Service::default()
    };
    let listener = TcpListener::bind(&bind).await?;
    println!("Sinalização do DStream em {}", listener.local_addr()?);
    let app = Router::new()
        .route("/health", get(health))
        .route("/ws", get(upgrade))
        .with_state(service.clone());
    let server = axum::serve(listener, app);
    if managed {
        server
            .with_graceful_shutdown(wait_until_idle(service))
            .await
    } else {
        server.await
    }
}

async fn health(State(service): State<Service>) -> impl IntoResponse {
    let mut lifetime = service.lifetime.lock().await;
    let status = if lifetime.closing {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        lifetime.last_active = Instant::now();
        StatusCode::OK
    };
    (status, [("x-dstream-signaling", "1")], "ok")
}

async fn wait_until_idle(service: Service) {
    let mut ticker = time::interval(Duration::from_secs(2));
    loop {
        ticker.tick().await;
        let rooms = service.rooms.lock().await;
        let mut lifetime = service.lifetime.lock().await;
        if !rooms.is_empty() {
            lifetime.last_active = Instant::now();
        } else if lifetime.last_active.elapsed() >= Duration::from_secs(60) {
            // Keep admission and the decision to stop synchronized across desktop instances.
            lifetime.closing = true;
            return;
        }
    }
}

async fn upgrade(
    State(service): State<Service>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let origin = headers.get(ORIGIN).and_then(|value| value.to_str().ok());
    if !origin.is_some_and(|value| service.origins.iter().any(|allowed| allowed == value)) {
        return StatusCode::FORBIDDEN.into_response();
    }

    ws.max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| handle(socket, service))
}

async fn handle(mut socket: WebSocket, service: Service) {
    let Ok(Some(Ok(Message::Text(first)))) =
        time::timeout(Duration::from_secs(8), socket.recv()).await
    else {
        return;
    };
    let Ok(first) = serde_json::from_str::<Value>(&first) else {
        return;
    };
    let (outbox, mut inbox) = mpsc::channel(96);
    let (code, participant) = match admit(&service, &first, outbox).await {
        Ok(connected) => connected,
        Err(code) => {
            let _ = send(&mut socket, json!({ "type": "error", "code": code })).await;
            return;
        }
    };

    let mut heartbeat = time::interval(Duration::from_secs(15));
    let mut last_pong = Instant::now();
    loop {
        tokio::select! {
            inbound = socket.recv() => match inbound {
                Some(Ok(Message::Text(message))) => {
                    if let Ok(message) = serde_json::from_str::<Value>(&message) {
                        forward(&service, &code, &participant, &message).await;
                    }
                }
                Some(Ok(Message::Pong(_))) => last_pong = Instant::now(),
                Some(Ok(Message::Ping(_))) => {}
                _ => break,
            },
            outbound = inbox.recv() => {
                let Some(message) = outbound else { break };
                let ended = message["type"] == "ended";
                if !send(&mut socket, message).await || ended { break; }
            }
            _ = heartbeat.tick() => {
                if last_pong.elapsed() > Duration::from_secs(45) { break; }
                let ping = socket.send(Message::Ping(Vec::new().into()));
                if !matches!(time::timeout(Duration::from_secs(4), ping).await, Ok(Ok(()))) { break; }
            }
        }
    }
    leave(&service, &code, participant).await;
}

async fn send(socket: &mut WebSocket, message: Value) -> bool {
    let sending = socket.send(Message::Text(message.to_string().into()));
    matches!(
        time::timeout(Duration::from_secs(4), sending).await,
        Ok(Ok(()))
    )
}

async fn admit(
    service: &Service,
    first: &Value,
    outbox: Outbox,
) -> Result<(String, Participant), &'static str> {
    let mut rooms = service.rooms.lock().await;
    if service.lifetime.lock().await.closing {
        return Err("busy");
    }
    match first["type"].as_str() {
        Some("host") => {
            if rooms.len() >= ROOM_LIMIT {
                return Err("busy");
            }
            let code = loop {
                let candidate = Alphanumeric.sample_string(&mut rand::rng(), 16);
                if !rooms.contains_key(&candidate) {
                    break candidate;
                }
            };
            outbox
                .try_send(json!({ "type": "ready", "code": &code }))
                .map_err(|_| "busy")?;
            rooms.insert(
                code.clone(),
                Room {
                    host: outbox,
                    viewers: HashMap::new(),
                },
            );
            Ok((code, Participant::Host))
        }
        Some("join") => {
            let code = first["code"]
                .as_str()
                .filter(|code| {
                    code.len() == 16 && code.bytes().all(|byte| byte.is_ascii_alphanumeric())
                })
                .ok_or("invalid")?;
            let room = rooms.get_mut(code).ok_or("invalid")?;
            if room.viewers.len() >= VIEWER_LIMIT {
                return Err("full");
            }
            let id = loop {
                let candidate = Alphanumeric.sample_string(&mut rand::rng(), 16);
                if !room.viewers.contains_key(&candidate) {
                    break candidate;
                }
            };
            outbox
                .try_send(json!({ "type": "ready", "code": code }))
                .map_err(|_| "busy")?;
            room.host
                .try_send(json!({ "type": "viewer", "peer": &id }))
                .map_err(|_| "busy")?;
            room.viewers.insert(id.clone(), outbox);
            Ok((code.to_owned(), Participant::Viewer(id)))
        }
        _ => Err("invalid"),
    }
}

async fn forward(service: &Service, code: &str, participant: &Participant, message: &Value) {
    let Some(kind) = message["type"].as_str() else {
        return;
    };
    let data = &message["data"];
    let valid = match kind {
        "ice" => data["candidate"]
            .as_str()
            .is_some_and(|candidate| !candidate.is_empty() && !candidate.contains(" typ relay ")),
        "offer" | "answer" => data["type"].as_str() == Some(kind) && data["sdp"].is_string(),
        _ => false,
    };
    if !valid {
        return;
    }

    let rooms = service.rooms.lock().await;
    let Some(room) = rooms.get(code) else { return };
    match participant {
        Participant::Host if kind != "answer" => {
            if let Some(viewer) = message["peer"].as_str().and_then(|id| room.viewers.get(id)) {
                let _ = viewer.try_send(json!({ "type": kind, "data": data }));
            }
        }
        Participant::Viewer(id) if kind != "offer" => {
            let _ = room
                .host
                .try_send(json!({ "type": kind, "peer": id, "data": data }));
        }
        _ => {}
    }
}

async fn leave(service: &Service, code: &str, participant: Participant) {
    let mut rooms = service.rooms.lock().await;
    match participant {
        Participant::Host => {
            if let Some(room) = rooms.remove(code) {
                for viewer in room.viewers.values() {
                    let _ = viewer.try_send(json!({ "type": "ended" }));
                }
            }
        }
        Participant::Viewer(peer) => {
            if let Some(room) = rooms.get_mut(code) {
                room.viewers.remove(&peer);
                let _ = room.host.try_send(json!({ "type": "left", "peer": peer }));
            }
        }
    }
}
