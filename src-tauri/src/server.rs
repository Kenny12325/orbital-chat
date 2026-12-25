// Servidor de sinalização embutido no app Tauri (mesmo protocolo do server.js).
// Sobe em 0.0.0.0:3000 ao abrir o app: amigos na mesma rede podem entrar pelo
// navegador em http://IP-DO-PC:3000 e o próprio app conecta em ws://localhost:3000.
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    extract::{
        ws::{rejection::WebSocketUpgradeRejection, Message, Utf8Bytes, WebSocket, WebSocketUpgrade},
        State,
    },
    http::header::{CACHE_CONTROL, CONTENT_TYPE},
    response::Response,
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::{sync::mpsc, time::timeout};

const MAX_MESSAGE: usize = 2_400_000; // folga para SDP e recursos sociais (sticker/som); chat é cortado em 2000
const QUEUE: usize = 256; // mensagens pendentes por pessoa antes de descartar
const PING_EVERY: Duration = Duration::from_secs(25);
const DEAD_AFTER: Duration = Duration::from_secs(70);

struct Peer {
    name: String,
    tx: mpsc::Sender<Utf8Bytes>,
}

#[derive(Default)]
struct Hub {
    rooms: Mutex<HashMap<String, HashMap<u64, Peer>>>,
    next_id: AtomicU64,
}

impl Hub {
    fn broadcast(&self, room: &str, msg: &Value, except: Option<u64>) {
        let text = Utf8Bytes::from(msg.to_string());
        if let Some(peers) = self.rooms.lock().unwrap().get(room) {
            for (id, peer) in peers {
                if Some(*id) != except {
                    let _ = peer.tx.try_send(text.clone());
                }
            }
        }
    }

    fn send(&self, room: &str, to: u64, msg: &Value) {
        if let Some(peer) = self.rooms.lock().unwrap().get(room).and_then(|r| r.get(&to)) {
            let _ = peer.tx.try_send(msg.to_string().into());
        }
    }
}

/// Texto do campo, sem espaços nas pontas e com no máximo `max` caracteres.
fn field(msg: &Value, key: &str, max: usize) -> String {
    let text = msg[key].as_str().unwrap_or_default().trim();
    text.chars().take(max).collect()
}

fn or(text: String, default: &str) -> String {
    if text.is_empty() { default.into() } else { text }
}

struct Session {
    id: u64,
    room: String,
    name: String,
}

fn join(hub: &Hub, msg: &Value, tx: &mpsc::Sender<Utf8Bytes>) -> Session {
    let name = or(field(msg, "name", 40), "Sem nome");
    let room = or(field(msg, "room", 40).to_lowercase(), "geral");
    let id = hub.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    {
        let mut rooms = hub.rooms.lock().unwrap();
        let peers = rooms.entry(room.clone()).or_default();
        let existing: Vec<Value> = peers
            .iter()
            .map(|(id, p)| json!({ "id": id.to_string(), "name": p.name }))
            .collect();
        let joined = json!({ "type": "joined", "id": id.to_string(), "room": room, "peers": existing });
        let _ = tx.try_send(joined.to_string().into());
        peers.insert(id, Peer { name: name.clone(), tx: tx.clone() });
    }
    let peer = json!({ "type": "peer-joined", "peer": { "id": id.to_string(), "name": name } });
    hub.broadcast(&room, &peer, Some(id));
    Session { id, room, name }
}

fn leave(hub: &Hub, me: &Session) {
    {
        let mut rooms = hub.rooms.lock().unwrap();
        if let Some(peers) = rooms.get_mut(&me.room) {
            peers.remove(&me.id);
            if peers.is_empty() {
                rooms.remove(&me.room);
            }
        }
    }
    let left = json!({ "type": "peer-left", "id": me.id.to_string(), "name": me.name });
    hub.broadcast(&me.room, &left, None);
}

fn handle(hub: &Hub, me: &Session, msg: &Value) {
    let id = me.id.to_string();
    match msg["type"].as_str() {
        Some("chat") => {
            let text = field(msg, "text", 2000);
            if !text.is_empty() {
                let at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
                let chat = json!({ "type": "chat", "from": id, "name": me.name, "text": text, "at": at });
                hub.broadcast(&me.room, &chat, None);
            }
        }
        // offer/answer/ice repassados para uma pessoa da mesma sala
        Some("signal") => {
            if let Some(to) = msg["to"].as_str().and_then(|t| t.parse().ok()) {
                hub.send(&me.room, to, &json!({ "type": "signal", "from": id, "data": msg["data"] }));
            }
        }
        Some("ext") => {
            // Recursos sociais: só repassa para a sala (teto já é o MAX_MESSAGE).
            let ext = json!({ "type": "ext", "from": id, "name": me.name, "kind": msg["kind"], "data": msg["data"] });
            hub.broadcast(&me.room, &ext, Some(me.id));
        }
        Some("state") if msg["state"].is_object() => {
            let state = json!({ "type": "peer-state", "id": id, "state": msg["state"] });
            hub.broadcast(&me.room, &state, Some(me.id));
        }
        _ => {}
    }
}

async fn connection(socket: WebSocket, hub: Arc<Hub>) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::channel::<Utf8Bytes>(QUEUE);

    let writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval(PING_EVERY);
        loop {
            let msg = tokio::select! {
                m = rx.recv() => match m { Some(text) => Message::Text(text), None => break },
                _ = ping.tick() => Message::Ping(Default::default()),
            };
            if sink.send(msg).await.is_err() {
                break;
            }
        }
    });

    let mut me: Option<Session> = None;
    // O navegador responde aos pings sozinho; silêncio longo = conexão morta.
    while let Ok(Some(Ok(frame))) = timeout(DEAD_AFTER, stream.next()).await {
        let Message::Text(text) = frame else { continue };
        let Ok(msg) = serde_json::from_str::<Value>(&text) else { continue };
        match &me {
            Some(me) => handle(&hub, me, &msg),
            None if msg["type"] == "join" => me = Some(join(&hub, &msg, &tx)),
            None => {}
        }
    }
    if let Some(me) = &me {
        leave(&hub, me);
    }
    writer.abort();
}

fn asset(mime: &'static str, body: &'static str) -> Response {
    ([(CONTENT_TYPE, mime), (CACHE_CONTROL, "no-cache")], body).into_response()
}

async fn index(
    State(hub): State<Arc<Hub>>,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    match ws {
        Ok(ws) => ws
            .max_message_size(MAX_MESSAGE)
            .on_upgrade(move |socket| connection(socket, hub)),
        Err(_) => asset("text/html; charset=utf-8", include_str!("../../public/index.html")),
    }
}

/// Sobe o servidor numa thread própria; se a porta já estiver ocupada
/// (outro Orbital aberto), apenas registra e segue sem servidor local.
pub fn start() {
    std::thread::spawn(|| {
        let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(r) => r,
            Err(e) => { eprintln!("Orbital: runtime do servidor falhou: {e}"); return; }
        };
        runtime.block_on(async {
            let port = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(3000u16);
            let app = Router::new()
                .route("/", get(index))
                .route("/app.js", get(|| async { asset("text/javascript; charset=utf-8", include_str!("../../public/app.js")) }))
                .route("/styles.css", get(|| async { asset("text/css; charset=utf-8", include_str!("../../public/styles.css")) }))
                .with_state(Arc::new(Hub::default()));
            match tokio::net::TcpListener::bind(("0.0.0.0", port)).await {
                Ok(listener) => {
                    println!("Orbital Chat (servidor embutido) em http://localhost:{port}");
                    let _ = axum::serve(listener, app).await;
                }
                Err(e) => eprintln!("Orbital: porta {port} ocupada, servidor local não subiu: {e}"),
            }
        });
    });
}
