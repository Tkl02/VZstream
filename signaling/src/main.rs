use std::{
    collections::HashMap,
    io::{self, Read, Write},
    net::{IpAddr, Ipv6Addr, SocketAddr, TcpListener},
    sync::Arc,
    time::Duration,
};

use axum::{
    Router,
    extract::{
        ConnectInfo, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, StatusCode, header::ORIGIN},
    response::{IntoResponse, Response},
    routing::get,
};
use axum_server::{
    Handle,
    tls_rustls::{RustlsAcceptor, RustlsConfig},
};
use rand::distr::{Alphanumeric, SampleString};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use socket2::{Domain, Protocol, Socket, Type};
use subtle::ConstantTimeEq;
use tokio::{
    sync::{Mutex, Semaphore, mpsc},
    time::{self, Instant},
};

const VIEWER_LIMIT: usize = 10;
const MAX_MESSAGE: usize = 64 * 1024;
const SOCKET_LIMIT: u32 = 32;
const FAILURES_PER_ADDRESS: u16 = 8;
const TOTAL_FAILURES: u16 = 64;
const ATTEMPT_WINDOW: Duration = Duration::from_secs(60);
type Outbox = mpsc::Sender<Value>;

#[derive(Default)]
struct Room {
    host: Option<Outbox>,
    viewers: HashMap<String, Outbox>,
}

struct Service {
    code: String,
    viewer_verifier: [u8; 32],
    host_verifier: [u8; 32],
    room: Mutex<Room>,
    attempts: Mutex<Attempts>,
    sockets: Arc<Semaphore>,
    shutdown: Handle<SocketAddr>,
}

struct Attempts {
    until: Instant,
    total: u16,
    addresses: HashMap<IpAddr, u16>,
}

impl Attempts {
    fn new(now: Instant) -> Self {
        Self {
            until: now + ATTEMPT_WINDOW,
            total: 0,
            addresses: HashMap::new(),
        }
    }

    fn allowed(&mut self, ip: IpAddr, now: Instant) -> bool {
        if now >= self.until {
            *self = Self::new(now);
        }
        self.total < TOTAL_FAILURES
            && self.addresses.get(&ip).copied().unwrap_or(0) < FAILURES_PER_ADDRESS
    }

    fn record_failure(&mut self, ip: IpAddr) {
        self.total += 1;
        *self.addresses.entry(ip).or_default() += 1;
    }
}

enum Participant {
    Host,
    Viewer(String),
}

fn token() -> String {
    let mut bytes = [0_u8; 16];
    rand::fill(&mut bytes);
    hex::encode(bytes)
}

fn verifier(value: &str) -> [u8; 32] {
    Sha256::digest(value.as_bytes()).into()
}

fn matches_token(value: &Value, expected: &[u8; 32]) -> bool {
    value
        .as_str()
        .is_some_and(|value| value.len() == 32 && bool::from(verifier(value).ct_eq(expected)))
}

fn listen_ipv6() -> io::Result<TcpListener> {
    let socket = Socket::new(Domain::IPV6, Type::STREAM, Some(Protocol::TCP))?;
    socket.set_only_v6(false)?;
    socket.bind(&SocketAddr::from((Ipv6Addr::UNSPECIFIED, 8787)).into())?;
    socket.listen(64)?;
    Ok(socket.into())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let listener = listen_ipv6().or_else(|_| TcpListener::bind("0.0.0.0:8787"))?;
    listener.set_nonblocking(true)?;
    let rcgen::CertifiedKey { cert, signing_key } =
        rcgen::generate_simple_self_signed(vec!["dstream.local".into()])?;
    let fingerprint = hex::encode(Sha256::digest(cert.der().as_ref()));
    let tls =
        RustlsConfig::from_der(vec![cert.der().to_vec()], signing_key.serialize_der()).await?;

    let code = Alphanumeric.sample_string(&mut rand::rng(), 8);
    let viewer_token = token();
    let host_token = token();
    let shutdown = Handle::new();
    let service = Arc::new(Service {
        code: code.clone(),
        viewer_verifier: verifier(&viewer_token),
        host_verifier: verifier(&host_token),
        room: Mutex::new(Room::default()),
        attempts: Mutex::new(Attempts::new(Instant::now())),
        sockets: Arc::new(Semaphore::new(SOCKET_LIMIT as usize)),
        shutdown: shutdown.clone(),
    });
    let sockets = service.sockets.clone();
    let router = Router::new().route("/ws", get(upgrade)).with_state(service);
    let acceptor = RustlsAcceptor::new(tls).handshake_timeout(Duration::from_secs(5));
    let server = axum_server::from_tcp(listener)?
        .acceptor(acceptor)
        .handle(shutdown);

    // The Electron process owns this pipe. Its closure ends the listener even after a crash.
    std::thread::spawn(|| {
        let _ = io::stdin().read(&mut [0]);
        std::process::exit(0);
    });
    println!(
        "{}",
        json!({
            "code": code, "token": viewer_token, "hostToken": host_token, "fingerprint": fingerprint
        })
    );
    io::stdout().flush()?;
    server
        .serve(router.into_make_service_with_connect_info::<SocketAddr>())
        .await?;
    // Upgraded WebSockets can still be delivering the end-of-stream signal.
    let _ = time::timeout(Duration::from_secs(2), sockets.acquire_many(SOCKET_LIMIT)).await;
    Ok(())
}

async fn upgrade(
    State(service): State<Arc<Service>>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if headers.contains_key(ORIGIN) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(permit) = service.sockets.clone().try_acquire_owned() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    ws.max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            handle(socket, service, address.ip().to_canonical()).await;
        })
}

async fn handle(mut socket: WebSocket, service: Arc<Service>, ip: IpAddr) {
    let Ok(Some(Ok(Message::Text(first)))) =
        time::timeout(Duration::from_secs(5), socket.recv()).await
    else {
        return;
    };
    let Ok(first) = serde_json::from_str::<Value>(&first) else {
        return;
    };
    let (outbox, mut inbox) = mpsc::channel(96);
    let participant = match admit(&service, ip, &first, outbox).await {
        Ok(participant) => participant,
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
                        forward(&service, &participant, &message).await;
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
    leave(&service, participant).await;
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
    ip: IpAddr,
    first: &Value,
    outbox: Outbox,
) -> Result<Participant, &'static str> {
    // The host uses a separate credential and its local connection cannot be locked out by viewers.
    if first["type"] == "host"
        && ip.is_loopback()
        && matches_token(&first["token"], &service.host_verifier)
    {
        let mut room = service.room.lock().await;
        if room.host.is_some() {
            return Err("busy");
        }
        outbox
            .try_send(json!({ "type": "ready", "code": service.code }))
            .map_err(|_| "busy")?;
        room.host = Some(outbox);
        return Ok(Participant::Host);
    }

    {
        let mut attempts = service.attempts.lock().await;
        if !attempts.allowed(ip, Instant::now()) {
            return Err("limited");
        }
        let valid_token = matches_token(&first["token"], &service.viewer_verifier);
        if first["type"] != "join" || first["code"] != service.code || !valid_token {
            attempts.record_failure(ip);
            return Err("invalid");
        }
    }

    let mut room = service.room.lock().await;
    let host = room.host.as_ref().ok_or("invalid")?;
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
        .try_send(json!({ "type": "ready", "code": service.code }))
        .map_err(|_| "busy")?;
    host.try_send(json!({ "type": "viewer", "peer": &id }))
        .map_err(|_| "busy")?;
    room.viewers.insert(id.clone(), outbox);
    Ok(Participant::Viewer(id))
}

fn is_direct_udp_candidate(candidate: &str) -> bool {
    let mut fields = candidate.split_ascii_whitespace();
    let Some(foundation) = fields.next() else {
        return false;
    };
    let Some(protocol) = fields.nth(1) else {
        return false;
    };
    let Some(marker) = fields.nth(3) else {
        return false;
    };
    foundation.starts_with("candidate:")
        && protocol.eq_ignore_ascii_case("udp")
        && marker == "typ"
        && matches!(fields.next(), Some("host" | "srflx" | "prflx"))
}

async fn forward(service: &Service, participant: &Participant, message: &Value) {
    let Some(kind) = message["type"].as_str() else {
        return;
    };
    let data = &message["data"];
    let valid = match kind {
        "audio-available" => matches!(participant, Participant::Host) && data.is_boolean(),
        "ice" => data["candidate"]
            .as_str()
            .is_some_and(is_direct_udp_candidate),
        "offer" | "answer" => {
            data["type"].as_str() == Some(kind)
                && data["sdp"].as_str().is_some_and(|sdp| {
                    sdp.lines().all(|line| {
                        !line.starts_with("a=candidate:") || is_direct_udp_candidate(&line[2..])
                    })
                })
        }
        _ => false,
    };
    if !valid {
        return;
    }

    let room = service.room.lock().await;
    match participant {
        Participant::Host if kind != "answer" => {
            if let Some(viewer) = message["peer"].as_str().and_then(|id| room.viewers.get(id)) {
                let _ = viewer.try_send(json!({ "type": kind, "data": data }));
            }
        }
        Participant::Viewer(id) if kind != "offer" => {
            if let Some(host) = &room.host {
                let _ = host.try_send(json!({ "type": kind, "peer": id, "data": data }));
            }
        }
        _ => {}
    }
}

async fn leave(service: &Service, participant: Participant) {
    let mut room = service.room.lock().await;
    match participant {
        Participant::Host => {
            room.host = None;
            for viewer in room.viewers.drain().map(|(_, viewer)| viewer) {
                let _ = viewer.try_send(json!({ "type": "ended" }));
            }
            service
                .shutdown
                .graceful_shutdown(Some(Duration::from_secs(2)));
        }
        Participant::Viewer(peer) => {
            room.viewers.remove(&peer);
            if let Some(host) = &room.host {
                let _ = host.try_send(json!({ "type": "left", "peer": peer }));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_direct_udp_candidates() {
        assert!(is_direct_udp_candidate(
            "candidate:1 1 UDP 123 127.0.0.1 50000 typ host"
        ));
        assert!(is_direct_udp_candidate(
            "candidate:1 1 udp 123 192.0.2.1 50000 typ srflx"
        ));
        assert!(is_direct_udp_candidate(
            "candidate:1 1 udp 123 192.0.2.1 50000 typ prflx"
        ));
        assert!(!is_direct_udp_candidate(
            "candidate:1 1 tcp 123 127.0.0.1 9 typ host tcptype active"
        ));
        assert!(!is_direct_udp_candidate(
            "candidate:1 1 udp 123 192.0.2.1 50000 typ relay"
        ));
        assert!(!is_direct_udp_candidate("candidate:1 1 UDP"));
    }

    #[test]
    fn limits_guesses_per_address_and_across_addresses() {
        let now = Instant::now();
        let mut attempts = Attempts::new(now);
        let other = IpAddr::from([127, 0, 0, 2]);
        for _ in 0..FAILURES_PER_ADDRESS {
            assert!(attempts.allowed(IpAddr::from([127, 0, 0, 1]), now));
            attempts.record_failure(IpAddr::from([127, 0, 0, 1]));
        }
        assert!(!attempts.allowed(IpAddr::from([127, 0, 0, 1]), now));
        for n in FAILURES_PER_ADDRESS..TOTAL_FAILURES {
            let ip = IpAddr::from([127, 0, 1, n as u8]);
            assert!(attempts.allowed(ip, now));
            attempts.record_failure(ip);
        }
        assert!(!attempts.allowed(other, now));
        assert!(attempts.allowed(other, now + ATTEMPT_WINDOW));
    }
}
