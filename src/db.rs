// Dados de quem entra com login: membros, sessões, servidores, canais e mensagens (SQLite).
use std::sync::{Mutex, MutexGuard};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::{json, Value};

pub struct Db(Mutex<Connection>);

#[derive(Clone, Debug)]
pub struct User {
    pub id: i64,
    pub name: String,
    pub photo: String,
    pub admin: bool,
}

impl User {
    pub fn key(&self) -> String {
        format!("u{}", self.id)
    }
}

const PAGE: i64 = 60;
const SESSION_MS: i64 = 30 * 24 * 3600 * 1000;
/// Servidor que já existia antes de haver vários; quem é liberado cai nele.
const FIRST: i64 = 1;
const MAX_OWNED: i64 = 20; // servidores por dono
const MAX_CHANNELS: i64 = 100; // canais por servidor

type Res<T> = rusqlite::Result<T>;

fn message(r: &Row) -> Res<Value> {
    let extra: String = r.get(5)?;
    Ok(json!({
        "id": r.get::<_, i64>(0)?, "channel": r.get::<_, i64>(1)?, "author": r.get::<_, String>(2)?,
        "ts": r.get::<_, i64>(3)?, "text": r.get::<_, String>(4)?,
        "extra": serde_json::from_str::<Value>(&extra).unwrap_or(Value::Null),
    }))
}

const COLS: &str = "SELECT id,channel,author,ts,text,extra FROM messages";

/// Código da mesa de jogos do servidor: segredo entre os membros, sem revelar o convite.
fn mesa_code(invite: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(format!("mesa:{invite}")).iter().take(10).map(|b| format!("{b:02x}")).collect()
}

/// Código curto o bastante para ditar e longo o bastante para ninguém adivinhar.
fn new_invite() -> String {
    crate::auth::random().chars().filter(char::is_ascii_alphanumeric).take(10).collect()
}

/// Vários servidores: cria as tabelas, liga os canais que já existiam ao primeiro servidor e põe nele
/// todos os membros. Roda a cada abertura e só muda o que falta; se cair no meio, nada fica pela metade.
fn migrate(c: &mut Connection, name: &str, now: i64) -> Res<()> {
    let t = c.transaction()?;
    t.execute_batch(
        "CREATE TABLE IF NOT EXISTS servers(id INTEGER PRIMARY KEY AUTOINCREMENT,nome TEXT NOT NULL,dono INTEGER NOT NULL DEFAULT 0,convite TEXT NOT NULL UNIQUE,criado INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS server_membros(server_id INTEGER NOT NULL,membro INTEGER NOT NULL,papel TEXT NOT NULL DEFAULT 'membro',PRIMARY KEY(server_id,membro));
        CREATE INDEX IF NOT EXISTS server_membros_membro ON server_membros(membro);
        CREATE INDEX IF NOT EXISTS messages_author ON messages(author,channel);",
    )?;
    if !t.query_row("SELECT count(*) FROM pragma_table_info('channels') WHERE name='server_id'", [], |r| r.get::<_, bool>(0))? {
        t.execute_batch("ALTER TABLE channels ADD COLUMN server_id INTEGER NOT NULL DEFAULT 1")?;
    }
    if t.query_row("SELECT count(*) FROM servers", [], |r| r.get::<_, i64>(0))? == 0 {
        t.execute(
            "INSERT INTO servers(id,nome,dono,convite,criado) VALUES(?1,?2,COALESCE((SELECT min(id) FROM members WHERE admin=1),0),?3,?4)",
            params![FIRST, name, new_invite(), now],
        )?;
        t.execute(
            "INSERT OR IGNORE INTO server_membros(server_id,membro,papel)
             SELECT s.id,m.id,CASE WHEN m.id=s.dono THEN 'dono' ELSE 'membro' END FROM members m JOIN servers s ON s.id=?1 ORDER BY m.id",
            [FIRST],
        )?;
        if t.query_row("SELECT count(*) FROM channels", [], |r| r.get::<_, i64>(0))? == 0 {
            default_channels(&t, FIRST)?;
        }
    }
    t.commit()
}

fn default_channels(c: &Connection, server: i64) -> Res<()> {
    c.execute(
        "INSERT INTO channels(category,name,kind,pos,server_id) VALUES('Texto','geral','text',1,?1),('Voz','Órbita','voice',2,?1)",
        [server],
    )
    .map(|_| ())
}

fn add_server(c: &Connection, owner: i64, name: &str, now: i64) -> Res<i64> {
    c.execute("INSERT INTO servers(nome,dono,convite,criado) VALUES(?1,?2,?3,?4)", params![name, owner, new_invite(), now])?;
    let id = c.last_insert_rowid();
    c.execute("INSERT INTO server_membros(server_id,membro,papel) VALUES(?1,?2,'dono')", [id, owner])?;
    default_channels(c, id)?;
    Ok(id)
}

/// Passa adiante os servidores de quem está saindo: vira dono quem entrou primeiro. Sem mais
/// ninguém, o servidor fica sem dono e só quem administra o Orbital mexe nele. `server` 0 = todos.
fn hand_over(c: &Connection, member: i64, server: i64) -> Res<()> {
    c.execute("DELETE FROM server_membros WHERE membro=?1 AND (?2=0 OR server_id=?2)", [member, server])?;
    c.execute(
        "UPDATE servers SET dono=COALESCE((SELECT membro FROM server_membros WHERE server_id=servers.id ORDER BY rowid LIMIT 1),0)
         WHERE dono=?1 AND (?2=0 OR id=?2)",
        [member, server],
    )?;
    c.execute(
        "UPDATE server_membros SET papel='dono' WHERE papel<>'dono' AND EXISTS(SELECT 1 FROM servers WHERE id=server_id AND dono=membro)",
        [],
    )
    .map(|_| ())
}

impl Db {
    pub fn open(path: &str, admin: &str, name: &str, now: i64) -> Res<Self> {
        let mut c = Connection::open(path)?;
        c.execute_batch(
            "PRAGMA journal_mode=DELETE; PRAGMA cache_size=-1024; PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY;
            CREATE TABLE IF NOT EXISTS channels(id INTEGER PRIMARY KEY,category TEXT NOT NULL,name TEXT NOT NULL,kind TEXT NOT NULL,pos INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS people(key TEXT PRIMARY KEY,name TEXT NOT NULL,photo TEXT NOT NULL DEFAULT '');
            CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT,channel INTEGER NOT NULL,author TEXT NOT NULL,ts INTEGER NOT NULL,text TEXT NOT NULL,extra TEXT NOT NULL DEFAULT '');
            CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel,id);
            CREATE TABLE IF NOT EXISTS members(id INTEGER PRIMARY KEY AUTOINCREMENT,email TEXT NOT NULL UNIQUE,sub TEXT UNIQUE,admin INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS requests(email TEXT PRIMARY KEY,name TEXT NOT NULL,ts INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,member INTEGER NOT NULL,expires INTEGER NOT NULL);",
        )?;
        if !admin.is_empty() {
            c.execute(
                "INSERT INTO members(email,admin) VALUES(?1,1) ON CONFLICT(email) DO UPDATE SET admin=1",
                [admin],
            )?;
        }
        migrate(&mut c, name, now)?;
        // administrador trocado no .env depois da migração também cai no primeiro servidor
        if !admin.is_empty() {
            c.execute(
                "INSERT INTO server_membros(server_id,membro) SELECT s.id,m.id FROM members m JOIN servers s ON s.id=?1
                 WHERE m.email=?2 AND NOT EXISTS(SELECT 1 FROM server_membros WHERE membro=m.id)",
                params![FIRST, admin],
            )?;
            // o primeiro servidor nunca fica sem dono se há quem administre
            c.execute(
                "UPDATE servers SET dono=(SELECT id FROM members WHERE email=?2) WHERE id=?1 AND dono=0
                 AND EXISTS(SELECT 1 FROM server_membros WHERE server_id=?1 AND membro=(SELECT id FROM members WHERE email=?2))",
                params![FIRST, admin],
            )?;
            c.execute("UPDATE server_membros SET papel='dono' WHERE server_id=?1 AND membro=(SELECT dono FROM servers WHERE id=?1)", [FIRST])?;
        }
        Ok(Db(Mutex::new(c)))
    }

    fn c(&self) -> MutexGuard<'_, Connection> {
        self.0.lock().unwrap()
    }

    // ---------- login ----------

    /// Libera quem está na lista. O `sub` do Google fica preso ao e-mail no primeiro acesso,
    /// então um e-mail reciclado por outra conta não herda a vaga.
    pub fn login(&self, email: &str, sub: &str, name: &str, now: i64) -> Res<Option<i64>> {
        let c = self.c();
        let found: Option<(i64, Option<String>)> = c
            .query_row("SELECT id,sub FROM members WHERE email=?1", [email], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        match found {
            Some((id, None)) => {
                c.execute("UPDATE members SET sub=?1 WHERE id=?2", params![sub, id])?;
                c.execute("INSERT OR IGNORE INTO people(key,name) VALUES(?1,?2)", params![format!("u{id}"), name])?;
                Ok(Some(id))
            }
            Some((id, Some(known))) if known == sub => Ok(Some(id)),
            Some(_) => Ok(None),
            None => {
                let full = c.query_row("SELECT count(*)>=50 FROM requests", [], |r| r.get::<_, bool>(0))?;
                if !full {
                    c.execute("INSERT OR REPLACE INTO requests VALUES(?1,?2,?3)", params![email, name, now])?;
                }
                Ok(None)
            }
        }
    }

    pub fn new_session(&self, hash: &str, member: i64, now: i64) -> Res<()> {
        let c = self.c();
        c.execute("DELETE FROM sessions WHERE expires<?1", [now])?;
        c.execute("INSERT INTO sessions VALUES(?1,?2,?3)", params![hash, member, now + SESSION_MS])?;
        Ok(())
    }

    pub fn end_session(&self, hash: &str) -> Res<()> {
        self.c().execute("DELETE FROM sessions WHERE hash=?1", [hash]).map(|_| ())
    }

    pub fn session_user(&self, hash: &str, now: i64) -> Res<Option<User>> {
        self.c()
            .query_row(
                "SELECT m.id,m.admin,p.name,p.photo FROM sessions s JOIN members m ON m.id=s.member
                 JOIN people p ON p.key='u'||m.id WHERE s.hash=?1 AND s.expires>?2",
                params![hash, now],
                |r| Ok(User { id: r.get(0)?, admin: r.get(1)?, name: r.get(2)?, photo: r.get(3)? }),
            )
            .optional()
    }

    // ---------- administração ----------

    pub fn admin_list(&self) -> Res<Value> {
        let c = self.c();
        let members: Vec<Value> = c
            .prepare("SELECT m.email,m.admin,m.sub IS NOT NULL,p.name FROM members m LEFT JOIN people p ON p.key='u'||m.id ORDER BY m.id")?
            .query_map([], |r| {
                Ok(json!({ "email": r.get::<_, String>(0)?, "admin": r.get::<_, bool>(1)?,
                    "joined": r.get::<_, bool>(2)?, "name": r.get::<_, Option<String>>(3)? }))
            })?
            .collect::<Res<_>>()?;
        let requests: Vec<Value> = c
            .prepare("SELECT email,name FROM requests ORDER BY ts DESC")?
            .query_map([], |r| Ok(json!({ "email": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)? })))?
            .collect::<Res<_>>()?;
        Ok(json!({ "members": members, "requests": requests }))
    }

    pub fn add_member(&self, email: &str) -> Res<()> {
        let c = self.c();
        if c.execute("INSERT OR IGNORE INTO members(email) VALUES(?1)", [email])? == 1 {
            // quem acaba de ser liberado começa no primeiro servidor, se ele ainda existir
            c.execute("INSERT INTO server_membros(server_id,membro) SELECT id,?2 FROM servers WHERE id=?1", [FIRST, c.last_insert_rowid()])?;
        }
        c.execute("DELETE FROM requests WHERE email=?1", [email])?;
        Ok(())
    }

    /// Tira a pessoa e encerra as sessões dela; as mensagens ficam. Administrador não sai por aqui.
    pub fn remove_member(&self, email: &str) -> Res<Option<i64>> {
        let mut guard = self.c();
        let c = guard.transaction()?;
        c.execute("DELETE FROM requests WHERE email=?1", [email])?;
        let id: Option<i64> =
            c.query_row("SELECT id FROM members WHERE email=?1 AND admin=0", [email], |r| r.get(0)).optional()?;
        if let Some(id) = id {
            c.execute("DELETE FROM sessions WHERE member=?1", [id])?;
            c.execute("DELETE FROM members WHERE id=?1", [id])?;
            hand_over(&c, id, 0)?;
        }
        c.commit()?;
        Ok(id)
    }

    pub fn email(&self, id: i64) -> Option<String> {
        self.c().query_row("SELECT email FROM members WHERE id=?1", [id], |r| r.get(0)).ok()
    }

    // ---------- servidores ----------

    /// Os servidores da pessoa; quem administra o Orbital vê também os outros, com `member` falso.
    pub fn servers(&self, user: &User) -> Res<Vec<Value>> {
        self.c()
            .prepare(
                "SELECT s.id,s.nome,s.dono,m.membro IS NOT NULL,s.convite FROM servers s LEFT JOIN server_membros m ON m.server_id=s.id AND m.membro=?1
                 WHERE m.membro IS NOT NULL OR ?2 ORDER BY m.membro IS NULL,s.id",
            )?
            .query_map(params![user.id, user.admin], |r| {
                Ok(json!({ "id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?,
                    "owner": format!("u{}", r.get::<_, i64>(2)?), "member": r.get::<_, bool>(3)?,
                    "mesa": mesa_code(&r.get::<_, String>(4)?) }))
            })?
            .collect()
    }

    pub fn is_member(&self, server: i64, member: i64) -> Res<bool> {
        self.c().query_row("SELECT EXISTS(SELECT 1 FROM server_membros WHERE server_id=?1 AND membro=?2)", [server, member], |r| r.get(0))
    }

    /// Pode ler e escrever: membros do servidor e quem administra o Orbital.
    pub fn can_enter(&self, server: i64, user: &User) -> Res<bool> {
        self.c().query_row(
            "SELECT EXISTS(SELECT 1 FROM servers WHERE id=?1 AND (?3 OR EXISTS(SELECT 1 FROM server_membros WHERE server_id=?1 AND membro=?2)))",
            params![server, user.id, user.admin],
            |r| r.get(0),
        )
    }

    /// Pode mudar canais, nome, convite e pessoas: o dono e quem administra o Orbital.
    pub fn can_manage(&self, server: i64, user: &User) -> Res<bool> {
        self.c().query_row(
            "SELECT EXISTS(SELECT 1 FROM servers WHERE id=?1 AND (?3 OR dono=?2))",
            params![server, user.id, user.admin],
            |r| r.get(0),
        )
    }

    /// Onde a pessoa entra: no servidor pedido, se puder; senão no primeiro dela; sem nenhum, ganha um.
    pub fn home(&self, user: &User, want: Option<i64>, now: i64) -> Res<i64> {
        if let Some(server) = want {
            if self.can_enter(server, user)? {
                return Ok(server);
            }
        }
        let mut c = self.c();
        let first: Option<i64> =
            c.query_row("SELECT min(server_id) FROM server_membros WHERE membro=?1", [user.id], |r| r.get(0))?;
        if let Some(server) = first {
            return Ok(server);
        }
        let t = c.transaction()?;
        let server = add_server(&t, user.id, "Meu servidor", now)?;
        t.commit()?;
        Ok(server)
    }

    /// `None` quando a pessoa já é dona do máximo permitido.
    pub fn create_server(&self, owner: i64, name: &str, now: i64) -> Res<Option<i64>> {
        let mut c = self.c();
        let t = c.transaction()?;
        if t.query_row("SELECT count(*) FROM servers WHERE dono=?1", [owner], |r| r.get::<_, i64>(0))? >= MAX_OWNED {
            return Ok(None);
        }
        let id = add_server(&t, owner, name, now)?;
        t.commit()?;
        Ok(Some(id))
    }

    pub fn join_server(&self, member: i64, invite: &str) -> Res<Option<i64>> {
        let c = self.c();
        let id: Option<i64> = c.query_row("SELECT id FROM servers WHERE convite=?1", [invite], |r| r.get(0)).optional()?;
        if let Some(id) = id {
            c.execute("INSERT OR IGNORE INTO server_membros(server_id,membro) VALUES(?1,?2)", [id, member])?;
        }
        Ok(id)
    }

    /// Falso para o dono que está sozinho: sair deixaria o servidor perdido, então ele precisa excluir.
    pub fn leave_server(&self, server: i64, member: i64) -> Res<bool> {
        let mut c = self.c();
        let t = c.transaction()?;
        let alone: bool = t.query_row(
            "SELECT EXISTS(SELECT 1 FROM servers WHERE id=?1 AND dono=?2) AND NOT EXISTS(SELECT 1 FROM server_membros WHERE server_id=?1 AND membro<>?2)",
            [server, member],
            |r| r.get(0),
        )?;
        if !alone {
            hand_over(&t, member, server)?;
        }
        t.commit()?;
        Ok(!alone)
    }

    /// Tira a pessoa e troca o convite, para o código antigo não servir de volta. Dono e
    /// administradores do Orbital não saem por aqui.
    pub fn kick_member(&self, server: i64, member: i64) -> Res<bool> {
        let mut c = self.c();
        let t = c.transaction()?;
        let gone = t.execute(
            "DELETE FROM server_membros WHERE server_id=?1 AND membro=?2 AND NOT EXISTS(SELECT 1 FROM servers WHERE id=?1 AND dono=?2)
             AND NOT EXISTS(SELECT 1 FROM members WHERE id=?2 AND admin=1)",
            [server, member],
        )? == 1;
        if gone {
            t.execute("UPDATE servers SET convite=?1 WHERE id=?2", params![new_invite(), server])?;
        }
        t.commit()?;
        Ok(gone)
    }

    /// Apaga o servidor com os canais e as mensagens dele.
    pub fn delete_server(&self, server: i64) -> Res<()> {
        let mut c = self.c();
        let t = c.transaction()?;
        t.execute("DELETE FROM messages WHERE channel IN (SELECT id FROM channels WHERE server_id=?1)", [server])?;
        t.execute("DELETE FROM channels WHERE server_id=?1", [server])?;
        t.execute("DELETE FROM server_membros WHERE server_id=?1", [server])?;
        t.execute("DELETE FROM servers WHERE id=?1", [server])?;
        t.commit()
    }

    pub fn rename_server(&self, server: i64, name: &str) -> Res<()> {
        self.c().execute("UPDATE servers SET nome=?1 WHERE id=?2", params![name, server]).map(|_| ())
    }

    pub fn invite(&self, server: i64, rotate: bool) -> Res<String> {
        let c = self.c();
        if rotate {
            c.execute("UPDATE servers SET convite=?1 WHERE id=?2", params![new_invite(), server])?;
        }
        c.query_row("SELECT convite FROM servers WHERE id=?1", [server], |r| r.get(0))
    }

    /// Falso quando o servidor já tem canais demais.
    pub fn create_channel(&self, server: i64, name: &str, voice: bool) -> Res<bool> {
        let (category, kind) = if voice { ("Voz", "voice") } else { ("Texto", "text") };
        self.c()
            .execute(
                "INSERT INTO channels(category,name,kind,pos,server_id)
                 SELECT ?1,?2,?3,(SELECT COALESCE(max(pos),0)+1 FROM channels WHERE server_id=?4),?4
                 WHERE (SELECT count(*) FROM channels WHERE server_id=?4)<?5",
                params![category, name, kind, server, MAX_CHANNELS],
            )
            .map(|n| n == 1)
    }

    /// Apaga o canal com as mensagens. O último canal de texto fica: a tela sempre abre em um.
    pub fn delete_channel(&self, server: i64, channel: i64) -> Res<bool> {
        let mut c = self.c();
        let t = c.transaction()?;
        let gone = t.execute(
            "DELETE FROM channels WHERE id=?1 AND server_id=?2
             AND (kind<>'text' OR (SELECT count(*) FROM channels WHERE server_id=?2 AND kind='text')>1)",
            [channel, server],
        )? == 1;
        if gone {
            t.execute("DELETE FROM messages WHERE channel=?1", [channel])?;
        }
        t.commit()?;
        Ok(gone)
    }

    pub fn channels(&self, server: i64) -> Res<Vec<Value>> {
        self.c()
            .prepare("SELECT id,category,name,kind,(SELECT max(id) FROM messages WHERE channel=channels.id) FROM channels WHERE server_id=?1 ORDER BY pos,id")?
            .query_map([server], |r| {
                Ok(json!({ "id": r.get::<_, i64>(0)?, "category": r.get::<_, String>(1)?, "name": r.get::<_, String>(2)?,
                    "kind": r.get::<_, String>(3)?, "last": r.get::<_, Option<i64>>(4)? }))
            })?
            .collect()
    }

    /// Quem aparece no servidor: os membros, quem já escreveu nele e quem administra o Orbital. As
    /// pessoas do histórico importado (chave `d…`) podem só ter sido mencionadas: vão no primeiro.
    pub fn people(&self, server: i64) -> Res<Value> {
        let c = self.c();
        let mut q = c.prepare(
            "SELECT p.key,p.name,p.photo,s.membro IS NOT NULL,COALESCE(m.admin,0) FROM people p
             LEFT JOIN members m ON p.key='u'||m.id LEFT JOIN server_membros s ON s.server_id=?1 AND s.membro=m.id
             WHERE s.membro IS NOT NULL OR m.admin=1 OR (?1=?2 AND p.key LIKE 'd%')
             OR EXISTS(SELECT 1 FROM channels c JOIN messages x ON x.author=p.key AND x.channel=c.id WHERE c.server_id=?1)",
        )?;
        let mut rows = q.query([server, FIRST])?;
        let mut people = serde_json::Map::new();
        while let Some(r) = rows.next()? {
            people.insert(r.get(0)?, json!({ "name": r.get::<_, String>(1)?, "photo": r.get::<_, String>(2)?, "member": r.get::<_, bool>(3)?, "admin": r.get::<_, bool>(4)? }));
        }
        Ok(people.into())
    }

    // ---------- conversa ----------

    /// Servidor e tipo do canal.
    pub fn channel(&self, id: i64) -> Option<(i64, String)> {
        self.c().query_row("SELECT server_id,kind FROM channels WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok().flatten()
    }

    pub fn history(&self, channel: i64, before: Option<i64>, around: Option<i64>) -> Res<Vec<Value>> {
        let c = self.c();
        let top = match around {
            // meia página depois da mensagem procurada
            Some(id) => c
                .query_row(
                    "SELECT max(id)+1 FROM (SELECT id FROM messages WHERE channel=?1 AND id>=?2 ORDER BY id LIMIT ?3)",
                    params![channel, id, PAGE / 2],
                    |r| r.get::<_, Option<i64>>(0),
                )?
                .unwrap_or(i64::MAX),
            None => before.unwrap_or(i64::MAX),
        };
        let mut rows: Vec<Value> = c
            .prepare(&format!("{COLS} WHERE channel=?1 AND id<?2 ORDER BY id DESC LIMIT ?3"))?
            .query_map(params![channel, top, PAGE], message)?
            .collect::<Res<_>>()?;
        rows.reverse();
        Ok(rows)
    }

    pub fn search(&self, server: i64, text: &str) -> Res<Vec<Value>> {
        let like = format!("%{}%", text.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"));
        self.c()
            .prepare(&format!("{COLS} WHERE channel IN (SELECT id FROM channels WHERE server_id=?2) AND text LIKE ?1 ESCAPE '\\' ORDER BY id DESC LIMIT 50"))?
            .query_map(params![like, server], message)?
            .collect()
    }

    pub fn post(&self, channel: i64, author: &str, ts: i64, text: &str, extra: &str) -> Res<Value> {
        let c = self.c();
        c.execute(
            "INSERT INTO messages(channel,author,ts,text,extra) VALUES(?1,?2,?3,?4,?5)",
            params![channel, author, ts, text, extra],
        )?;
        c.query_row(&format!("{COLS} WHERE id=?1"), [c.last_insert_rowid()], message)
    }

    /// Cada um apaga as suas; com `any` (dono ou administrador), qualquer uma do servidor.
    pub fn delete(&self, id: i64, server: i64, user: &User, any: bool) -> Res<Option<i64>> {
        let c = self.c();
        let channel: Option<i64> = c
            .query_row(
                "SELECT channel FROM messages WHERE id=?1 AND (author=?2 OR ?3) AND channel IN (SELECT id FROM channels WHERE server_id=?4)",
                params![id, user.key(), any, server],
                |r| r.get(0),
            )
            .optional()?;
        if channel.is_some() {
            c.execute("DELETE FROM messages WHERE id=?1", [id])?;
        }
        Ok(channel)
    }

    pub fn profile(&self, user: &User) -> Res<()> {
        self.c()
            .execute("UPDATE people SET name=?1,photo=?2 WHERE key=?3", params![user.name, user.photo, user.key()])
            .map(|_| ())
    }
}
