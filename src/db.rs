// Dados do servidor com login: membros, sessões, canais e mensagens (SQLite).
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

impl Db {
    pub fn open(path: &str, admin: &str) -> Res<Self> {
        let c = Connection::open(path)?;
        c.execute_batch(
            "PRAGMA journal_mode=DELETE; PRAGMA cache_size=-1024; PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS channels(id INTEGER PRIMARY KEY,category TEXT NOT NULL,name TEXT NOT NULL,kind TEXT NOT NULL,pos INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS people(key TEXT PRIMARY KEY,name TEXT NOT NULL,photo TEXT NOT NULL DEFAULT '');
            CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT,channel INTEGER NOT NULL,author TEXT NOT NULL,ts INTEGER NOT NULL,text TEXT NOT NULL,extra TEXT NOT NULL DEFAULT '');
            CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel,id);
            CREATE TABLE IF NOT EXISTS members(id INTEGER PRIMARY KEY AUTOINCREMENT,email TEXT NOT NULL UNIQUE,sub TEXT UNIQUE,admin INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS removed(email TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS requests(email TEXT PRIMARY KEY,name TEXT NOT NULL,ts INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,member INTEGER NOT NULL,expires INTEGER NOT NULL);",
        )?;
        if c.query_row("SELECT count(*) FROM channels", [], |r| r.get::<_, i64>(0))? == 0 {
            c.execute_batch("INSERT INTO channels VALUES(1,'Texto','geral','text',1),(2,'Voz','Órbita','voice',2);")?;
        }
        if !admin.is_empty() {
            c.execute(
                "INSERT INTO members(email,admin) VALUES(?1,1) ON CONFLICT(email) DO UPDATE SET admin=1",
                [admin],
            )?;
        }
        Ok(Db(Mutex::new(c)))
    }

    fn c(&self) -> MutexGuard<'_, Connection> {
        self.0.lock().unwrap()
    }

    // ---------- login ----------

    /// Libera quem está na lista. O `sub` do Google fica preso ao e-mail no primeiro acesso,
    /// então um e-mail reciclado por outra conta não herda a vaga.
    /// Com `open`, quem ainda não está na lista entra nela (até 50 pessoas), menos quem já foi tirado.
    pub fn login(&self, email: &str, sub: &str, name: &str, now: i64, open: bool) -> Res<Option<i64>> {
        let c = self.c();
        if open {
            c.execute(
                "INSERT OR IGNORE INTO members(email) SELECT ?1 WHERE (SELECT count(*) FROM members)<50
                 AND NOT EXISTS(SELECT 1 FROM removed WHERE email=?1)",
                [email],
            )?;
            c.execute("DELETE FROM requests WHERE email IN (SELECT email FROM members)", [])?;
        }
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
        c.execute("INSERT OR IGNORE INTO members(email) VALUES(?1)", [email])?;
        c.execute("DELETE FROM requests WHERE email=?1", [email])?;
        c.execute("DELETE FROM removed WHERE email=?1", [email])?;
        Ok(())
    }

    /// Tira a pessoa e encerra as sessões dela; as mensagens ficam. Administrador não sai por aqui.
    pub fn remove_member(&self, email: &str) -> Res<Option<i64>> {
        let c = self.c();
        c.execute("DELETE FROM requests WHERE email=?1", [email])?;
        c.execute("INSERT OR IGNORE INTO removed SELECT ?1 WHERE NOT EXISTS(SELECT 1 FROM members WHERE email=?1 AND admin=1)", [email])?;
        let id: Option<i64> =
            c.query_row("SELECT id FROM members WHERE email=?1 AND admin=0", [email], |r| r.get(0)).optional()?;
        if let Some(id) = id {
            c.execute("DELETE FROM sessions WHERE member=?1", [id])?;
            c.execute("DELETE FROM members WHERE id=?1", [id])?;
        }
        Ok(id)
    }

    // ---------- conversa ----------

    pub fn overview(&self) -> Res<(Value, Value)> {
        let c = self.c();
        let channels: Vec<Value> = c
            .prepare("SELECT id,category,name,kind,(SELECT max(id) FROM messages WHERE channel=channels.id) FROM channels ORDER BY pos")?
            .query_map([], |r| {
                Ok(json!({ "id": r.get::<_, i64>(0)?, "category": r.get::<_, String>(1)?, "name": r.get::<_, String>(2)?,
                    "kind": r.get::<_, String>(3)?, "last": r.get::<_, Option<i64>>(4)? }))
            })?
            .collect::<Res<_>>()?;
        let mut people = serde_json::Map::new();
        let mut q = c.prepare("SELECT key,name,photo,EXISTS(SELECT 1 FROM members WHERE 'u'||id=key) FROM people")?;
        let mut rows = q.query([])?;
        while let Some(r) = rows.next()? {
            people.insert(r.get(0)?, json!({ "name": r.get::<_, String>(1)?, "photo": r.get::<_, String>(2)?, "member": r.get::<_, bool>(3)? }));
        }
        Ok((channels.into(), people.into()))
    }

    pub fn channel_kind(&self, id: i64) -> Option<String> {
        self.c().query_row("SELECT kind FROM channels WHERE id=?1", [id], |r| r.get(0)).optional().ok().flatten()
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

    pub fn search(&self, text: &str) -> Res<Vec<Value>> {
        let like = format!("%{}%", text.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"));
        self.c()
            .prepare(&format!("{COLS} WHERE text LIKE ?1 ESCAPE '\\' ORDER BY id DESC LIMIT 50"))?
            .query_map([like], message)?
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

    /// Cada um apaga as suas; administrador apaga qualquer uma.
    pub fn delete(&self, id: i64, user: &User) -> Res<Option<i64>> {
        let c = self.c();
        let channel: Option<i64> = c
            .query_row(
                "SELECT channel FROM messages WHERE id=?1 AND (author=?2 OR ?3)",
                params![id, user.key(), user.admin],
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entrada_aberta() {
        let path = std::env::temp_dir().join(format!("orbital-teste-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let db = Db::open(path.to_str().unwrap(), "dono@example.com").unwrap();
        assert_eq!(db.login("a@example.com", "1", "A", 0, false).unwrap(), None);
        let id = db.login("a@example.com", "1", "A", 0, true).unwrap();
        assert!(id.is_some());
        assert_eq!(db.admin_list().unwrap()["requests"].as_array().unwrap().len(), 0);
        // depois de fechar, quem entrou continua e gente nova só pede
        assert_eq!(db.login("a@example.com", "1", "A", 0, false).unwrap(), id);
        assert_eq!(db.login("b@example.com", "2", "B", 0, false).unwrap(), None);
        // outra conta com o mesmo e-mail e quem foi tirado ficam de fora
        assert_eq!(db.login("a@example.com", "9", "A", 0, true).unwrap(), None);
        db.remove_member("a@example.com").unwrap();
        assert_eq!(db.login("a@example.com", "1", "A", 0, true).unwrap(), None);
        db.add_member("a@example.com").unwrap();
        assert!(db.login("a@example.com", "1", "A", 0, true).unwrap().is_some());
        for i in 0..60 {
            db.login(&format!("c{i}@example.com"), &format!("c{i}"), "C", 0, true).unwrap();
        }
        assert_eq!(db.admin_list().unwrap()["members"].as_array().unwrap().len(), 50);
        std::fs::remove_file(path).unwrap();
    }
}
