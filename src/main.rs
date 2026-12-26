// Orbital Chat — página embutida no binário, sinalização WebSocket e, com o login do Google
// configurado, servidores permanentes com canais e histórico.
//
// Dois modos convivem:
// - sala por código: sem conta, só na memória (mesmo protocolo do server.js);
// - servidores com login: só e-mails liberados, mensagens guardadas no SQLite. Cada conexão está em um
//   servidor por vez e só recebe o que é dele.
mod auth;
mod db;

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use axum::{
    body::Bytes,
    extract::{
        ws::{rejection::WebSocketUpgradeRejection, Message, Utf8Bytes, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, FromRequestParts, Path, Query, State,
    },
    http::{
        header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_SECURITY_POLICY, CONTENT_TYPE, HOST, LOCATION, ORIGIN, REFERRER_POLICY, SET_COOKIE, X_CONTENT_TYPE_OPTIONS},
        request::Parts,
        HeaderMap, StatusCode,
    },
    response::{AppendHeaders, Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use db::{Db, User};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::{sync::mpsc, time::timeout};

const MAX_MESSAGE: usize = 96 * 1024; // SDP ou foto da sala por código; chat é cortado em 2000
const MAX_IMAGE: usize = 1024 * 1024;
const MAX_IMAGES_TOTAL: u64 = 2 * 1024 * 1024 * 1024;
const QUEUE: usize = 256; // mensagens pendentes por pessoa antes de descartar
const PING_EVERY: Duration = Duration::from_secs(25);
const DEAD_AFTER: Duration = Duration::from_secs(70);

struct Conn {
    tx: mpsc::Sender<Utf8Bytes>,
    name: String,
    /// Conta do servidor com login; vazio para quem entrou por código.
    user: Option<User>,
    /// "g:<código>" para sala avulsa, "v:<canal>" para canal de voz.
    room: Option<String>,
    state: Value,
    /// Servidor aberto nesta conexão; vazio antes do "enter" e na sala por código.
    server: Option<i64>,
}

struct App {
    conns: Mutex<HashMap<u64, Conn>>,
    next_id: AtomicU64,
    db: Db,
    google: Option<auth::Google>,
    images: String,
    /// Segredo em comum com o jogo, para assinar os passes.
    game: Option<String>,
    /// Logins feitos no navegador que o app do Android ainda vai buscar (hash do bilhete).
    tickets: Mutex<HashMap<String, auth::Ticket>>,
    /// Retransmissor (coturn): endereço e segredo em comum com ele.
    relay: Option<(String, String)>,
}

type Shared = Arc<App>;

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

impl App {
    /// Acesso de um dia ao retransmissor, usado só quando dois PCs não se alcançam direto.
    fn relay(&self) -> Value {
        let Some((ip, secret)) = &self.relay else { return Value::Null };
        let (user, pass) = auth::relay_pass(secret, now() / 1000 + 24 * 3600);
        json!({ "urls": [format!("turn:{ip}:3478?transport=udp"), format!("turn:{ip}:3478?transport=tcp")], "username": user, "credential": pass })
    }

    fn send_where(&self, msg: &Value, pick: impl Fn(u64, &Conn) -> bool) {
        let text = Utf8Bytes::from(msg.to_string());
        for (id, c) in self.conns.lock().unwrap().iter() {
            if pick(*id, c) {
                let _ = c.tx.try_send(text.clone());
            }
        }
    }

    fn to_room(&self, room: &str, msg: &Value, except: u64) {
        self.send_where(msg, |id, c| id != except && c.room.as_deref() == Some(room));
    }

    /// Para quem está com este servidor aberto.
    fn to_server(&self, server: i64, msg: &Value) {
        self.send_where(msg, |_, c| c.server == Some(server));
    }

    fn to_conn(&self, id: u64, msg: &Value) {
        self.send_where(msg, |i, _| i == id);
    }

    fn deny(&self, id: u64, text: &str) {
        self.to_conn(id, &json!({ "type": "server-error", "text": text }));
    }

    /// Quem está com o servidor aberto e quem está em cada canal de voz dele.
    fn roster(&self, server: i64) {
        // online: conta -> conexões abertas, da mais antiga para a mais nova
        let (mut online, mut voice) = (HashMap::<String, BTreeSet<u64>>::new(), HashMap::<String, Vec<Value>>::new());
        for (id, c) in self.conns.lock().unwrap().iter().filter(|(_, c)| c.server == Some(server)) {
            let Some(user) = &c.user else { continue };
            online.entry(user.key()).or_default().insert(*id);
            if let Some(channel) = c.room.as_deref().and_then(|r| r.strip_prefix("v:")) {
                let on = |k: &str| c.state[k] == true;
                voice.entry(channel.into()).or_default().push(json!({ "id": id.to_string(), "who": user.key(),
                    "muted": on("muted"), "voice": on("voice"), "sharing": on("sharing"), "deaf": on("deaf") }));
            }
        }
        self.to_server(server, &json!({ "type": "roster", "online": online, "voice": voice }));
    }

    /// Conexões logadas que passam no filtro, com a conta de cada uma.
    fn logged(&self, pick: impl Fn(&Conn, &User) -> bool) -> Vec<(u64, User)> {
        let conns = self.conns.lock().unwrap();
        conns.iter().filter_map(|(id, c)| c.user.as_ref().filter(|u| pick(c, u)).map(|u| (*id, u.clone()))).collect()
    }

    /// Abre um servidor nesta conexão (o pedido, se a pessoa puder; senão o primeiro dela). Sai da voz
    /// do anterior: a chamada também é de um servidor só.
    fn open_server(&self, id: u64, user: &User, want: Option<i64>) {
        let load = || {
            let server = self.db.home(user, want, now())?;
            Ok::<_, rusqlite::Error>((server, self.db.is_member(server, user.id)?, self.db.servers(user)?, self.db.channels(server)?, self.db.people(server)?))
        };
        let (server, member, servers, channels, people) = match load() {
            Ok(all) => all,
            Err(e) => return eprintln!("servidor não abriu: {e}"),
        };
        self.leave_room(id);
        let before = match self.conns.lock().unwrap().get_mut(&id) {
            Some(c) => c.server.replace(server),
            None => return,
        };
        if let Some(before) = before.filter(|b| *b != server) {
            self.roster(before);
        }
        self.to_server(server, &person(user, member)); // quem já estava aberto pode não conhecer a pessoa
        self.to_conn(id, &json!({ "type": "welcome", "conn": id.to_string(), "me": user.key(), "admin": user.admin,
            "server": server, "servers": servers, "channels": channels, "people": people }));
        self.roster(server);
    }

    /// Nome, dono ou entrada mudou: cada um recebe de novo a própria lista de servidores.
    fn servers_changed(&self) {
        for (id, user) in self.logged(|c, _| c.server.is_some()) {
            if let Ok(servers) = self.db.servers(&user) {
                self.to_conn(id, &json!({ "type": "servers", "servers": servers }));
            }
        }
    }

    fn channels_changed(&self, server: i64) {
        if let Ok(channels) = self.db.channels(server) {
            self.to_server(server, &json!({ "type": "channels", "channels": channels }));
        }
    }

    /// Tira a conta deste servidor em todos os aparelhos dela e abre outro no lugar.
    fn move_out(&self, server: i64, member: i64, notice: Option<&str>) {
        self.to_server(server, &json!({ "type": "person-left", "key": format!("u{member}") }));
        for (id, user) in self.logged(|c, u| c.server == Some(server) && u.id == member) {
            self.open_server(id, &user, None);
            if let Some(text) = notice {
                self.deny(id, text);
            }
        }
        self.servers_changed();
    }

    fn enter_room(&self, id: u64, room: String, label: &str) {
        self.leave_room(id);
        let (name, who, peers) = {
            let mut conns = self.conns.lock().unwrap();
            let who = |c: &Conn| c.user.as_ref().map(User::key);
            let peers: Vec<Value> = conns
                .iter()
                .filter(|(_, c)| c.room.as_deref() == Some(&room))
                .map(|(id, c)| json!({ "id": id.to_string(), "name": c.name, "who": who(c) }))
                .collect();
            let Some(me) = conns.get_mut(&id) else { return };
            me.room = Some(room.clone());
            me.state = Value::Null;
            (me.name.clone(), who(me), peers)
        };
        self.to_conn(id, &json!({ "type": "joined", "id": id.to_string(), "room": label, "peers": peers, "relay": self.relay() }));
        let peer = json!({ "id": id.to_string(), "name": name, "who": who });
        self.to_room(&room, &json!({ "type": "peer-joined", "peer": peer }), id);
    }

    /// Tira o acesso da pessoa ao Orbital e derruba as conexões dela na hora. Não vale para administradores.
    fn expel(&self, email: &str) {
        let Ok(Some(member)) = self.db.remove_member(email) else { return };
        self.send_where(&json!({ "type": "person-left", "key": format!("u{member}") }), |_, c| c.server.is_some());
        let mut open = HashSet::new();
        for (conn, _) in self.logged(|_, u| u.id == member) {
            self.leave_room(conn);
            let gone = self.conns.lock().unwrap().remove(&conn);
            open.extend(gone.and_then(|c| c.server));
        }
        for server in open {
            self.roster(server);
        }
        self.servers_changed(); // os servidores dela podem ter trocado de dono
    }

    fn leave_room(&self, id: u64) {
        let left = {
            let mut conns = self.conns.lock().unwrap();
            conns.get_mut(&id).and_then(|c| c.room.take().map(|r| (r, c.name.clone())))
        };
        if let Some((room, name)) = left {
            self.to_room(&room, &json!({ "type": "peer-left", "id": id.to_string(), "name": name }), id);
        }
    }

    fn user(&self, headers: &HeaderMap) -> Option<User> {
        let token = auth::cookie(headers, auth::SESSION)?;
        self.db.session_user(&auth::hash(&token), now()).ok().flatten()
    }

    fn handle(&self, id: u64, msg: &Value) {
        let (user, name, room, server) = {
            let conns = self.conns.lock().unwrap();
            let Some(c) = conns.get(&id) else { return };
            (c.user.clone(), c.name.clone(), c.room.clone(), c.server)
        };
        let kind = msg["type"].as_str().unwrap_or_default();
        if let (Some(user), Some(server)) = (&user, server) {
            if kind.starts_with("server-") || kind.starts_with("channel-") {
                return self.handle_server(id, user, server, kind, msg);
            }
        }
        match (kind, user, server) {
            // sala por código, sem conta: só existe em instalação sem login (desenvolvimento)
            ("join", _, None) if room.is_none() && self.google.is_none() => {
                let code = or(field(msg, "room", 40).to_lowercase(), "geral");
                if let Some(c) = self.conns.lock().unwrap().get_mut(&id) {
                    c.name = or(field(msg, "name", 40), "Sem nome");
                    c.user = None;
                }
                self.enter_room(id, format!("g:{code}"), &code);
            }
            ("chat", _, None) => {
                let text = field(msg, "text", 2000);
                if let (Some(room), false) = (room, text.is_empty()) {
                    let chat = json!({ "type": "chat", "from": id.to_string(), "name": name, "text": text, "at": now() });
                    self.to_room(&room, &chat, 0);
                }
            }
            // offer/answer/ice repassados para uma pessoa da mesma sala
            ("signal", _, _) => {
                let to = msg["to"].as_str().and_then(|t| t.parse::<u64>().ok());
                if let (Some(to), Some(room)) = (to, room) {
                    let signal = json!({ "type": "signal", "from": id.to_string(), "data": msg["data"] });
                    self.send_where(&signal, |i, c| i == to && c.room.as_deref() == Some(&room));
                }
            }
            ("state", _, _) if msg["state"].is_object() => {
                let Some(room) = room else { return };
                if let Some(c) = self.conns.lock().unwrap().get_mut(&id) {
                    c.state = msg["state"].clone();
                }
                self.to_room(&room, &json!({ "type": "peer-state", "id": id.to_string(), "state": msg["state"] }), id);
                if let Some(server) = server {
                    self.roster(server);
                }
            }
            ("enter", Some(user), None) if room.is_none() => self.open_server(id, &user, msg["server"].as_i64()),
            ("voice", Some(_), Some(server)) => {
                match msg["channel"].as_i64() {
                    Some(ch) if self.db.channel(ch).is_some_and(|(s, kind)| s == server && kind == "voice") => {
                        self.enter_room(id, format!("v:{ch}"), &ch.to_string());
                    }
                    _ => self.leave_room(id),
                }
                self.roster(server);
            }
            ("post", Some(user), Some(server)) => {
                let (text, image) = (field(msg, "text", 2000), field(msg, "image", 64));
                let image_ok = !image.is_empty() && image_type(&image).is_some();
                let Some(ch) = msg["channel"].as_i64() else { return };
                if (text.is_empty() && !image_ok) || !self.db.channel(ch).is_some_and(|(s, _)| s == server) {
                    return;
                }
                let mut extra = json!({});
                if image_ok {
                    extra["img"] = image.into();
                }
                if let Some(q) = msg["quote"].as_array().filter(|q| q.len() == 2) {
                    let cut = |v: &Value, n| v.as_str().unwrap_or_default().chars().take(n).collect::<String>();
                    extra["q"] = json!([cut(&q[0], 40), cut(&q[1], 160)]);
                }
                let extra = if extra == json!({}) { String::new() } else { extra.to_string() };
                match self.db.post(ch, &user.key(), now(), &text, &extra) {
                    Ok(m) => self.to_server(server, &json!({ "type": "message", "message": m })),
                    Err(e) => eprintln!("mensagem não gravada: {e}"),
                }
            }
            ("delete", Some(user), Some(server)) => {
                if let Some(mid) = msg["id"].as_i64() {
                    let any = self.db.can_manage(server, &user).unwrap_or(false);
                    if let Ok(Some(ch)) = self.db.delete(mid, server, &user, any) {
                        self.to_server(server, &json!({ "type": "deleted", "id": mid, "channel": ch }));
                    }
                }
            }
            // dono ou administrador: tirar um aparelho da chamada deste servidor
            ("kick", Some(user), Some(server)) if self.db.can_manage(server, &user).unwrap_or(false) => {
                let Some(conn) = msg["conn"].as_str().and_then(|c| c.parse::<u64>().ok()) else { return };
                let in_call = self.conns.lock().unwrap().get(&conn).is_some_and(|c| c.server == Some(server) && c.room.is_some());
                if in_call {
                    self.leave_room(conn);
                    self.to_conn(conn, &json!({ "type": "kicked", "by": name }));
                    self.roster(server);
                }
            }
            // só administradores: tirar o acesso de uma conta ao Orbital inteiro
            ("expel", Some(user), Some(_)) if user.admin => {
                let member = msg["key"].as_str().and_then(|k| k.strip_prefix('u')).and_then(|k| k.parse().ok());
                if let Some(email) = member.and_then(|m| self.db.email(m)) {
                    self.expel(&email);
                }
            }
            ("profile", Some(mut user), Some(_)) => {
                user.name = or(field(msg, "name", 40), &user.name);
                let photo = field(msg, "photo", 64);
                if image_type(&photo).is_some() {
                    user.photo = photo;
                }
                if self.db.profile(&user).is_ok() {
                    for c in self.conns.lock().unwrap().values_mut() {
                        if c.user.as_ref().is_some_and(|u| u.id == user.id) {
                            c.name = user.name.clone();
                            c.user = Some(user.clone());
                        }
                    }
                    let mut open: HashSet<i64> = self.db.servers(&user).unwrap_or_default().iter().filter_map(|s| s["id"].as_i64()).collect();
                    open.extend(server);
                    for s in open {
                        self.to_server(s, &person(&user, self.db.is_member(s, user.id).unwrap_or(false)));
                    }
                }
            }
            _ => {}
        }
    }

    /// Pedidos sobre servidores e canais. Os que mexem no servidor aberto trazem o id dele em `server`:
    /// se a pessoa foi parar em outro no meio do caminho, o pedido não cai no servidor errado.
    fn handle_server(&self, id: u64, user: &User, server: i64, kind: &str, msg: &Value) {
        let done = match kind {
            // por enquanto é um servidor só, com todo mundo dentro
            "server-create" | "server-join" | "server-leave" | "server-delete" | "server-invite" if !MANY_SERVERS => {
                self.deny(id, "Por enquanto o Orbital tem um servidor só.");
                Ok(())
            }
            "server-create" => self.server_create(id, user, &field(msg, "nome", 40)),
            "server-join" => self.server_join(id, user, &field(msg, "convite", 64)),
            "server-switch" => {
                if let Some(to) = msg["id"].as_i64().filter(|to| *to != server) {
                    match self.db.can_enter(to, user) {
                        Ok(true) => self.open_server(id, user, Some(to)),
                        Ok(false) => self.deny(id, "Você não faz mais parte desse servidor."),
                        Err(e) => eprintln!("servidor: {e}"),
                    }
                }
                Ok(())
            }
            _ if msg["server"].as_i64().is_some_and(|s| s != server) => Ok(()),
            "server-leave" => self.server_leave(id, user, server),
            "server-invite" => self.server_invite(id, user, server, msg["trocar"] == true),
            _ => match self.db.can_manage(server, user) {
                Ok(true) => self.manage(id, server, kind, msg),
                Ok(false) => {
                    self.deny(id, "Só quem é dono do servidor pode fazer isso.");
                    Ok(())
                }
                Err(e) => Err(e),
            },
        };
        if let Err(e) = done {
            eprintln!("{kind}: {e}");
            self.deny(id, "Não deu certo. Tente de novo.");
        }
    }

    fn server_create(&self, id: u64, user: &User, name: &str) -> rusqlite::Result<()> {
        if name.is_empty() {
            return Ok(());
        }
        match self.db.create_server(user.id, name, now())? {
            Some(new) => {
                self.open_server(id, user, Some(new));
                self.servers_changed();
            }
            None => self.deny(id, "Você já tem servidores demais. Exclua um antes de criar outro."),
        }
        Ok(())
    }

    fn server_join(&self, id: u64, user: &User, invite: &str) -> rusqlite::Result<()> {
        match self.db.join_server(user.id, invite)? {
            Some(to) => {
                self.open_server(id, user, Some(to));
                self.servers_changed();
            }
            None => self.deny(id, "Esse convite não existe ou foi trocado. Peça um novo."),
        }
        Ok(())
    }

    fn server_leave(&self, id: u64, user: &User, server: i64) -> rusqlite::Result<()> {
        if !self.db.is_member(server, user.id)? {
            return Ok(());
        }
        if self.db.leave_server(server, user.id)? {
            self.move_out(server, user.id, None);
        } else {
            self.deny(id, "Só você está neste servidor. Para se livrar dele, use Excluir servidor.");
        }
        Ok(())
    }

    fn server_invite(&self, id: u64, user: &User, server: i64, rotate: bool) -> rusqlite::Result<()> {
        if rotate && !self.db.can_manage(server, user)? {
            self.deny(id, "Só quem é dono do servidor pode trocar o convite.");
            return Ok(());
        }
        let invite = self.db.invite(server, rotate)?;
        self.to_conn(id, &json!({ "type": "server-invite", "server": server, "convite": invite }));
        Ok(())
    }

    /// Só chega aqui o dono do servidor ou quem administra o Orbital.
    fn manage(&self, id: u64, server: i64, kind: &str, msg: &Value) -> rusqlite::Result<()> {
        match kind {
            "server-rename" => {
                let name = field(msg, "nome", 40);
                if !name.is_empty() {
                    self.db.rename_server(server, &name)?;
                    self.servers_changed();
                }
            }
            "server-delete" => {
                self.db.delete_server(server)?;
                for (conn, user) in self.logged(|c, _| c.server == Some(server)) {
                    self.open_server(conn, &user, None);
                    if conn != id {
                        self.deny(conn, "Esse servidor foi excluído.");
                    }
                }
                self.servers_changed();
            }
            "server-kick" => {
                let member = msg["key"].as_str().and_then(|k| k.strip_prefix('u')).and_then(|k| k.parse::<i64>().ok());
                if let Some(member) = member {
                    if self.db.kick_member(server, member)? {
                        self.move_out(server, member, Some("Você foi tirado do servidor."));
                    }
                }
            }
            "channel-create" => {
                let (name, voice) = (field(msg, "nome", 40), msg["kind"] == "voice");
                if !name.is_empty() {
                    if self.db.create_channel(server, &name, voice)? {
                        self.channels_changed(server);
                    } else {
                        self.deny(id, "Este servidor já tem canais demais.");
                    }
                }
            }
            "channel-delete" => {
                let Some(channel) = msg["id"].as_i64() else { return Ok(()) };
                if !self.db.delete_channel(server, channel)? {
                    self.deny(id, "O servidor precisa de pelo menos um canal de texto.");
                    return Ok(());
                }
                let room = format!("v:{channel}");
                for (conn, _) in self.logged(|c, _| c.room.as_deref() == Some(&room)) {
                    self.leave_room(conn);
                }
                self.channels_changed(server);
                self.roster(server);
            }
            _ => {}
        }
        Ok(())
    }
}

fn person(user: &User, member: bool) -> Value {
    json!({ "type": "person", "key": user.key(), "name": user.name, "photo": user.photo, "member": member, "admin": user.admin })
}

/// Texto do campo, sem espaços nas pontas e com no máximo `max` caracteres.
fn field(msg: &Value, key: &str, max: usize) -> String {
    msg[key].as_str().unwrap_or_default().trim().chars().take(max).collect()
}

fn or(text: String, default: &str) -> String {
    if text.is_empty() { default.into() } else { text }
}

/// Limite de ritmo: `max` de uma vez, `rate` por segundo depois disso.
struct Bucket {
    max: f32,
    rate: f32,
    left: f32,
    last: Instant,
}

impl Bucket {
    fn new(max: f32, rate: f32) -> Self {
        Bucket { max, rate, left: max, last: Instant::now() }
    }

    fn take(&mut self) -> bool {
        self.left = (self.left + self.last.elapsed().as_secs_f32() * self.rate).min(self.max);
        self.last = Instant::now();
        let ok = self.left >= 1.0;
        if ok {
            self.left -= 1.0;
        }
        ok
    }
}

async fn connection(socket: WebSocket, app: Shared, user: Option<User>) {
    let id = app.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::channel::<Utf8Bytes>(QUEUE);
    let name = user.as_ref().map_or(String::new(), |u| u.name.clone());
    app.conns.lock().unwrap().insert(id, Conn { tx, name, user, room: None, state: Value::Null, server: None });

    // Termina sozinho quando a conexão sai de `conns` (o `tx` vive só lá).
    let mut writer = tokio::spawn(async move {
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
        let _ = sink.close().await;
    });

    // Conversa: 20 de uma vez e 2 por segundo. Sinais da chamada: 400 e 40 por segundo.
    let (mut talk, mut signals) = (Bucket::new(20.0, 2.0), Bucket::new(400.0, 40.0));
    loop {
        // O navegador responde aos pings sozinho; silêncio longo = conexão morta.
        let frame = tokio::select! {
            f = timeout(DEAD_AFTER, stream.next()) => f,
            _ = &mut writer => break,
        };
        let Ok(Some(Ok(frame))) = frame else { break };
        let Message::Text(text) = frame else { continue };
        let Ok(msg) = serde_json::from_str::<Value>(&text) else { continue };
        let bucket = if matches!(msg["type"].as_str(), Some("signal" | "state")) { &mut signals } else { &mut talk };
        if !bucket.take() {
            continue;
        }
        app.handle(id, &msg);
    }
    app.leave_room(id);
    let gone = app.conns.lock().unwrap().remove(&id);
    if let Some(server) = gone.and_then(|c| c.server) {
        app.roster(server);
    }
    writer.abort();
}

// ---------- HTTP ----------

/// Pedido vindo da própria página. Barra outro site de usar o cookie de quem está logado.
fn same_origin(headers: &HeaderMap) -> bool {
    let get = |h| headers.get(h).and_then(|v: &axum::http::HeaderValue| v.to_str().ok());
    match (get(ORIGIN), get(HOST)) {
        (Some(origin), Some(host)) => origin.split_once("://").is_some_and(|(_, o)| o == host),
        _ => false,
    }
}

/// Exige sessão válida; em rotas que mudam algo, também a mesma origem.
struct Member(User);

impl FromRequestParts<Shared> for Member {
    type Rejection = StatusCode;
    async fn from_request_parts(parts: &mut Parts, app: &Shared) -> Result<Self, StatusCode> {
        if parts.method != "GET" && !same_origin(&parts.headers) {
            return Err(StatusCode::FORBIDDEN);
        }
        app.user(&parts.headers).map(Member).ok_or(StatusCode::UNAUTHORIZED)
    }
}

struct Admin;

impl FromRequestParts<Shared> for Admin {
    type Rejection = StatusCode;
    async fn from_request_parts(parts: &mut Parts, app: &Shared) -> Result<Self, StatusCode> {
        let Member(user) = Member::from_request_parts(parts, app).await?;
        if user.admin { Ok(Admin) } else { Err(StatusCode::FORBIDDEN) }
    }
}

/// Vários servidores ficam para depois: o código está pronto, mas desligado. A tela tem a mesma chave (`VARIOS` no app.js).
const MANY_SERVERS: bool = false;

const CSP: &str = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; \
    connect-src 'self' ws: wss: https://mesa.178-105-150-139.sslip.io; style-src 'self'; object-src 'none'; base-uri 'none'; \
    frame-src https://mesa.178-105-150-139.sslip.io; form-action 'self'; frame-ancestors 'none'";

fn asset(mime: &'static str, body: impl Into<axum::body::Body>) -> Response {
    let headers = [
        (CONTENT_TYPE, mime),
        (CACHE_CONTROL, "no-cache"),
        (CONTENT_SECURITY_POLICY, CSP),
        (X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (REFERRER_POLICY, "no-referrer"),
    ];
    (headers, body.into()).into_response()
}

async fn index(
    State(app): State<Shared>,
    headers: HeaderMap,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    match ws {
        Ok(ws) if same_origin(&headers) => {
            let user = app.user(&headers);
            ws.max_message_size(MAX_MESSAGE).on_upgrade(move |socket| connection(socket, app, user))
        }
        Ok(_) => StatusCode::FORBIDDEN.into_response(),
        // visita comum, sem pedido de WebSocket
        Err(_) => asset("text/html; charset=utf-8", include_str!("../public/index.html").replace("__VERSAO__", page_version())),
    }
}

/// Muda sempre que a página muda: é o que diz aos apps abertos que saiu versão nova.
fn page_version() -> &'static str {
    static V: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    V.get_or_init(|| {
        auth::hash(concat!(
            include_str!("../public/index.html"), include_str!("../public/app.js"), include_str!("../public/settings.js"),
            include_str!("../public/call.js"), include_str!("../public/styles.css"),
        ))[..12].to_string()
    })
}

/// `apk` é o versionCode publicado, anotado ao lado do arquivo na hora de subir.
async fn version() -> Response {
    let apk = std::fs::read_to_string("/baixar/apk.txt").ok().and_then(|t| t.trim().parse::<i64>().ok()).unwrap_or(0);
    ([(CACHE_CONTROL, "no-store")], Json(json!({ "pagina": page_version(), "apk": apk }))).into_response()
}

#[derive(Deserialize)]
struct Table {
    server: i64,
}

/// Uma sala de jogos por servidor, aberta a todos os membros. O passe diz ao jogo quem é a pessoa.
async fn game(State(app): State<Shared>, Member(user): Member, Query(q): Query<Table>) -> Response {
    if !app.db.can_enter(q.server, &user).unwrap_or(false) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(secret) = &app.game else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
    let pass = auth::game_pass(secret, &json!({
        "s": format!("orb-s{}", q.server), "ns": app.db.server_name(q.server).unwrap_or_default(),
        "o": auth::game_id(&user.key()), "n": user.name, "ate": now() + 24 * 3600 * 1000,
    }));
    ([(CACHE_CONTROL, "no-store")], Json(json!({ "passe": pass }))).into_response()
}

async fn me(State(app): State<Shared>, headers: HeaderMap) -> Json<Value> {
    let user = app.user(&headers).map(|u| json!({ "key": u.key(), "name": u.name, "photo": u.photo, "admin": u.admin }));
    Json(json!({ "login": app.google.is_some(), "user": user }))
}

#[derive(Deserialize)]
struct FromApp {
    app: Option<String>,
}

async fn login(State(app): State<Shared>, headers: HeaderMap, Query(from): Query<FromApp>) -> Response {
    let challenge = from.app.filter(|c| auth::is_challenge(c));
    // o Google volta sempre para o endereço principal, e o cookie precisa nascer nele
    let host = headers.get(HOST).and_then(|h| h.to_str().ok()).unwrap_or_default();
    if let Some(url) = app.google.as_ref().and_then(|g| g.elsewhere(host)) {
        let url = challenge.map_or(url.clone(), |c| format!("{url}?app={c}"));
        return (StatusCode::SEE_OTHER, [(LOCATION, url)]).into_response();
    }
    // sem app, apaga o desafio que tenha sobrado de uma tentativa anterior
    let from_app = challenge.map_or(auth::set_cookie(auth::APP, "", 0), |c| auth::set_cookie(auth::APP, &c, 600));
    match app.google.as_ref().map(auth::Google::start) {
        Some((url, started)) => {
            let cookies = AppendHeaders([(SET_COOKIE, auth::set_cookie(auth::STATE, &started, 600)), (SET_COOKIE, from_app)]);
            (StatusCode::SEE_OTHER, cookies, [(LOCATION, url)]).into_response()
        }
        None => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

#[derive(Deserialize)]
struct Callback {
    code: Option<String>,
    state: Option<String>,
}

fn notice(status: StatusCode, title: &str, text: &str) -> Response {
    let esc = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let page = format!(
        "<!DOCTYPE html><html lang=pt-BR><meta charset=utf-8><meta name=viewport content='width=device-width'><title>Orbital</title>\
         <link rel=stylesheet href=/styles.css><section class=join-screen><div class=join-card><h1>{}</h1><p class=lead>{}</p>\
         <a class='btn primary' href=/>Voltar</a></div></section>",
        esc(title), esc(text)
    );
    (status, [(CONTENT_SECURITY_POLICY, CSP)], Html(page)).into_response()
}

async fn privacy() -> Response {
    notice(
        StatusCode::OK,
        "Privacidade",
        "Ao entrar com o Google, o Orbital recebe só seu nome, seu e-mail e o identificador da conta, usados para \
         reconhecer você. Ficam guardados neste servidor, junto com as mensagens e imagens que você envia, visíveis \
         apenas para as pessoas liberadas. Voz, tela e arquivos vão direto entre os participantes e não são gravados. \
         Nada é vendido, usado em anúncios nem repassado. Para apagar seus dados, peça a quem administra o servidor.",
    )
}

/// Login pedido pelo app: o navegador só devolve um bilhete curto, de um uso.
fn back_to_app(app: &App, challenge: String, member: i64) -> Response {
    let ticket = auth::random();
    let mut tickets = app.tickets.lock().unwrap();
    tickets.retain(|_, t| t.alive(now()));
    tickets.insert(auth::hash(&ticket), auth::Ticket::new(challenge, member, now()));
    drop(tickets);
    let page = format!(
        "<!DOCTYPE html><html lang=pt-BR><meta charset=utf-8><meta name=viewport content='width=device-width'><title>Orbital</title>\
         <meta http-equiv=refresh content='0;url=orbital://entrar?t={ticket}'><link rel=stylesheet href=/styles.css>\
         <section class=join-screen><div class=join-card><h1>Tudo certo</h1><p class=lead>Agora é só voltar para o app.</p>\
         <a class='btn primary' href='orbital://entrar?t={ticket}'>Abrir o Orbital</a></div></section>"
    );
    let cookies = AppendHeaders([(SET_COOKIE, auth::set_cookie(auth::STATE, "", 0)), (SET_COOKIE, auth::set_cookie(auth::APP, "", 0))]);
    (cookies, [(CONTENT_SECURITY_POLICY, CSP), (CACHE_CONTROL, "no-store"), (REFERRER_POLICY, "no-referrer")], Html(page)).into_response()
}

#[derive(Deserialize)]
struct Exchange {
    t: String,
    v: String,
}

async fn app_session(State(app): State<Shared>, Query(q): Query<Exchange>) -> Response {
    let ticket = app.tickets.lock().unwrap().remove(&auth::hash(&q.t));
    let token = auth::random();
    let ok = ticket.filter(|t| t.opens(&q.v, now())).is_some_and(|t| app.db.new_session(&auth::hash(&token), t.member, now()).is_ok());
    if !ok {
        return notice(StatusCode::BAD_REQUEST, "Login não concluído", "Volte e tente entrar com o Google de novo.");
    }
    (StatusCode::SEE_OTHER, [(LOCATION, "/"), (SET_COOKIE, &auth::set_cookie(auth::SESSION, &token, 30 * 24 * 3600))]).into_response()
}

async fn callback(State(app): State<Shared>, headers: HeaderMap, Query(q): Query<Callback>) -> Response {
    let fail = || notice(StatusCode::BAD_REQUEST, "Login não concluído", "Volte e tente entrar com o Google de novo.");
    let (Some(code), Some(state)) = (q.code, q.state) else { return fail() };
    let Some(started) = auth::cookie(&headers, auth::STATE) else { return fail() };
    let worker = app.clone();
    let who = tokio::task::spawn_blocking(move || worker.google.as_ref()?.finish(&started, &state, &code, now())).await;
    let Ok(Some(who)) = who else { return fail() };
    match app.db.login(&who.email, &who.sub, &who.name, now()) {
        Ok(Some(member)) => {
            if let Some(challenge) = auth::cookie(&headers, auth::APP).filter(|c| auth::is_challenge(c)) {
                return back_to_app(&app, challenge, member);
            }
            let token = auth::random();
            if app.db.new_session(&auth::hash(&token), member, now()).is_err() {
                return fail();
            }
            let cookies = AppendHeaders([
                (SET_COOKIE, auth::set_cookie(auth::SESSION, &token, 30 * 24 * 3600)),
                (SET_COOKIE, auth::set_cookie(auth::STATE, "", 0)),
            ]);
            (StatusCode::SEE_OTHER, cookies, [(LOCATION, "/")]).into_response()
        }
        Ok(None) => notice(
            StatusCode::FORBIDDEN,
            "Falta liberar você",
            &format!("O pedido de {} foi enviado a quem administra o servidor. Quando liberarem, entre de novo.", who.email),
        ),
        Err(e) => {
            eprintln!("login: {e}");
            fail()
        }
    }
}

async fn logout(State(app): State<Shared>, headers: HeaderMap) -> Response {
    if !same_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if let Some(token) = auth::cookie(&headers, auth::SESSION) {
        let _ = app.db.end_session(&auth::hash(&token));
    }
    ([(SET_COOKIE, auth::set_cookie(auth::SESSION, "", 0))], StatusCode::NO_CONTENT).into_response()
}

fn reply<T: Into<Value>>(r: rusqlite::Result<T>) -> Response {
    match r {
        Ok(v) => ([(CACHE_CONTROL, "no-store")], Json(v.into())).into_response(),
        Err(e) => {
            eprintln!("banco: {e}");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[derive(Deserialize)]
struct Page {
    before: Option<i64>,
    around: Option<i64>,
}

async fn history(State(app): State<Shared>, Member(user): Member, Path(id): Path<i64>, Query(p): Query<Page>) -> Response {
    let Some((server, _)) = app.db.channel(id) else { return StatusCode::NOT_FOUND.into_response() };
    if !app.db.can_enter(server, &user).unwrap_or(false) {
        return StatusCode::FORBIDDEN.into_response();
    }
    reply(app.db.history(id, p.before, p.around))
}

#[derive(Deserialize)]
struct Search {
    q: String,
    server: i64,
}

async fn search(State(app): State<Shared>, Member(user): Member, Query(s): Query<Search>) -> Response {
    if !app.db.can_enter(s.server, &user).unwrap_or(false) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let text: String = s.q.trim().chars().take(100).collect();
    if text.chars().count() < 2 { reply(Ok(json!([]))) } else { reply(app.db.search(s.server, &text)) }
}

async fn members(State(app): State<Shared>, _: Admin) -> Response {
    reply(app.db.admin_list())
}

#[derive(Deserialize)]
struct Change {
    email: String,
    remove: bool,
}

async fn change_member(State(app): State<Shared>, _: Admin, Json(c): Json<Change>) -> Response {
    let email = c.email.trim().to_lowercase();
    if email.len() > 254 || !email.split_once('@').is_some_and(|(a, b)| !a.is_empty() && b.contains('.')) || email.contains(char::is_whitespace) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if !c.remove {
        return reply(app.db.add_member(&email).and_then(|_| app.db.admin_list()));
    }
    app.expel(&email);
    reply(app.db.admin_list())
}

/// Nome de imagem guardada: 32 letras hexadecimais + extensão conhecida.
fn image_type(name: &str) -> Option<&'static str> {
    let (stem, ext) = name.split_once('.')?;
    if stem.len() != 32 || !stem.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    match ext {
        "webp" => Some("image/webp"),
        "jpg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

async fn upload(State(app): State<Shared>, _: Member, body: Bytes) -> Response {
    let ext = match &body[..] {
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "webp",
        [0xFF, 0xD8, 0xFF, ..] => "jpg",
        [b'G', b'I', b'F', b'8', ..] => "gif",
        _ => return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response(),
    };
    let used: u64 = std::fs::read_dir(&app.images)
        .map(|d| d.flatten().filter_map(|f| f.metadata().ok()).map(|m| m.len()).sum())
        .unwrap_or(0);
    if used + body.len() as u64 > MAX_IMAGES_TOTAL {
        return StatusCode::INSUFFICIENT_STORAGE.into_response();
    }
    let hex: String = Sha256::digest(&body).iter().take(16).map(|b| format!("{b:02x}")).collect();
    let name = format!("{hex}.{ext}");
    match std::fs::write(format!("{}/{name}", app.images), &body) {
        Ok(()) => Json(json!({ "name": name })).into_response(),
        Err(e) => {
            eprintln!("imagem não gravada: {e}");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn image(State(app): State<Shared>, _: Member, Path(name): Path<String>) -> Response {
    let Some(mime) = image_type(&name) else { return StatusCode::NOT_FOUND.into_response() };
    match std::fs::read(format!("{}/{name}", app.images)) {
        Ok(data) => {
            let headers = [(CONTENT_TYPE, mime), (CACHE_CONTROL, "private, max-age=31536000, immutable"), (X_CONTENT_TYPE_OPTIONS, "nosniff")];
            (headers, data).into_response()
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

/// App do Windows: lido do disco só na hora do download, para não ficar na RAM.
async fn download() -> Response {
    match std::fs::read("/baixar/OrbitalChat.exe") {
        Ok(exe) => ([(CONTENT_TYPE, "application/vnd.microsoft.portable-executable")], exe).into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

/// App do Android (APK), lido só na hora do download.
async fn download_apk() -> Response {
    match std::fs::read("/baixar/OrbitalChat.apk") {
        Ok(apk) => ([(CONTENT_TYPE, "application/vnd.android.package-archive"), (CONTENT_DISPOSITION, "attachment; filename=\"OrbitalChat.apk\"")], apk).into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let var = |k: &str, default: &str| std::env::var(k).ok().filter(|v| !v.is_empty()).unwrap_or(default.into());
    let port: u16 = var("PORT", "3000").parse().unwrap_or(3000);
    let data = var("ORBITAL_DATA", "data");
    let images = format!("{data}/img");
    std::fs::create_dir_all(&images).expect("sem pasta de dados");
    let db = Db::open(&format!("{data}/orbital.db"), &var("ORBITAL_ADMIN", "").trim().to_lowercase(), &var("ORBITAL_NOME", "Orbital"), now()).expect("banco não abriu");
    let relay = Some((var("ORBITAL_RELE_IP", ""), var("ORBITAL_RELE_SEGREDO", ""))).filter(|(ip, secret)| !ip.is_empty() && !secret.is_empty());
    let app = Arc::new(App { conns: Mutex::default(), next_id: AtomicU64::new(0), db, google: auth::Google::from_env(), images, game: Some(var("MESA_SEGREDO", "")).filter(|s| !s.is_empty()), tickets: Mutex::default(), relay });

    let js = |body: &'static str| get(move || async move { asset("text/javascript; charset=utf-8", body) });
    let router = Router::new()
        .route("/", get(index))
        .route("/app.js", js(include_str!("../public/app.js")))
        .route("/settings.js", js(include_str!("../public/settings.js")))
        .route("/logo.png", get(|| async { asset("image/png", include_bytes!("../public/logo.png").as_slice()) }))
        .route("/call.js", js(include_str!("../public/call.js")))
        .route("/styles.css", get(|| async { asset("text/css; charset=utf-8", include_str!("../public/styles.css")) }))
        .route("/baixar/OrbitalChat.exe", get(download))
        .route("/baixar/OrbitalChat.apk", get(download_apk))
        .route("/privacidade", get(privacy))
        .route("/auth/google", get(login))
        .route("/auth/callback", get(callback))
        .route("/auth/app", get(app_session))
        .route("/auth/logout", post(logout))
        .route("/api/me", get(me))
        .route("/api/versao", get(version))
        .route("/api/mesa", get(game))
        .route("/api/channels/{id}/messages", get(history))
        .route("/api/search", get(search))
        .route("/api/members", get(members).post(change_member))
        .route("/api/images", post(upload))
        .route("/img/{name}", get(image))
        .layer(DefaultBodyLimit::max(MAX_IMAGE))
        .with_state(app);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await.expect("porta ocupada");
    println!("Orbital Chat rodando em http://localhost:{port}");
    tokio::select! {
        r = axum::serve(listener, router) => r.expect("servidor caiu"),
        _ = shutdown() => {}
    }
}

/// Como PID 1 no contêiner, sem isto o `docker stop` esperaria 10 s.
async fn shutdown() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("sinal");
    tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
}
