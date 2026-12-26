// Login com Google (OpenID Connect, código de autorização + PKCE) e sessão por cookie.
// O segredo do Google e os tokens nunca saem do servidor; o navegador só recebe um cookie HttpOnly.
use std::time::Duration;

use axum::http::{header::COOKIE, HeaderMap};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const SESSION: &str = "__Host-orbital";
pub const STATE: &str = "__Host-orbital-login";

/// Desafio do app do Android enquanto a pessoa entra pelo navegador.
pub const APP: &str = "__Host-orbital-app";

/// Um login feito no navegador à espera do app que o pediu.
pub struct Ticket {
    challenge: String,
    pub member: i64,
    until: i64,
}

impl Ticket {
    pub fn new(challenge: String, member: i64, now: i64) -> Self {
        Ticket { challenge, member, until: now + 120_000 }
    }
    pub fn alive(&self, now: i64) -> bool {
        self.until > now
    }
    /// Só quem guarda o segredo que gerou o desafio troca o bilhete por sessão.
    pub fn opens(&self, verifier: &str, now: i64) -> bool {
        self.alive(now) && hash(verifier) == self.challenge
    }
}

/// SHA-256 em base64url: 43 caracteres, sem nada que escape de um cookie.
pub fn is_challenge(text: &str) -> bool {
    text.len() == 43 && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub struct Google {
    id: String,
    secret: String,
    /// Endereço público, ex.: https://orbital.exemplo.com
    base: String,
}

pub struct Identity {
    pub email: String,
    pub sub: String,
    pub name: String,
}

pub fn random() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("sem aleatoriedade");
    B64.encode(bytes)
}

/// O banco guarda só o hash: quem ler o arquivo não consegue usar as sessões.
pub fn hash(text: &str) -> String {
    B64.encode(Sha256::digest(text))
}

pub fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.to_string())
}

pub fn set_cookie(name: &str, value: &str, max_age: i64) -> String {
    format!("{name}={value}; Path=/; Max-Age={max_age}; HttpOnly; Secure; SameSite=Lax")
}

fn encode(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

impl Google {
    pub fn from_env() -> Option<Self> {
        let var = |k| std::env::var(k).ok().filter(|v| !v.is_empty());
        Some(Google {
            id: var("GOOGLE_CLIENT_ID")?,
            secret: var("GOOGLE_CLIENT_SECRET")?,
            base: var("ORBITAL_URL")?.trim_end_matches('/').to_string(),
        })
    }

    fn redirect(&self) -> String {
        format!("{}/auth/callback", self.base)
    }

    /// Endereço de login a usar quando a pessoa chegou por outro domínio.
    pub fn elsewhere(&self, host: &str) -> Option<String> {
        let main = self.base.split_once("://").map_or("", |(_, h)| h);
        (host != main).then(|| format!("{}/auth/google", self.base))
    }

    /// Devolve (endereço do Google, valor do cookie). O cookie HttpOnly guarda state, verifier e
    /// nonce: o retorno só vale no navegador que começou, e o servidor não acumula logins pendentes.
    pub fn start(&self) -> (String, String) {
        let (state, verifier, nonce) = (random(), random(), random());
        let url = format!(
            "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id={}&redirect_uri={}&scope={}&state={state}&nonce={nonce}&code_challenge={}&code_challenge_method=S256&prompt=select_account",
            encode(&self.id), encode(&self.redirect()), encode("openid email profile"), hash(&verifier),
        );
        (url, format!("{state}.{verifier}.{nonce}"))
    }

    /// Troca o código pela identidade. Bloqueante: chamar em `spawn_blocking`.
    pub fn finish(&self, cookie: &str, state: &str, code: &str, now: i64) -> Option<Identity> {
        let (verifier, nonce) = started(cookie, state)?;
        let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(10))).build().into();
        let body = agent
            .post("https://oauth2.googleapis.com/token")
            .send_form([
                ("grant_type", "authorization_code"),
                ("code", code),
                ("client_id", &self.id),
                ("client_secret", &self.secret),
                ("redirect_uri", &self.redirect()),
                ("code_verifier", verifier),
            ])
            .map_err(|e| eprintln!("login: Google recusou a troca do código: {e}"))
            .ok()?
            .body_mut()
            .read_to_string()
            .ok()?;
        let token: Value = serde_json::from_str(&body).ok()?;
        claims(token["id_token"].as_str()?, &self.id, nonce, now)
    }
}

/// Confere o state e devolve (verifier, nonce).
fn started<'a>(cookie: &'a str, state: &str) -> Option<(&'a str, &'a str)> {
    let (known, rest) = cookie.split_once('.')?;
    if known.is_empty() || known != state {
        return None;
    }
    rest.split_once('.')
}

/// O id_token chega direto do Google por TLS, então a assinatura é dispensável (OIDC Core 3.1.3.7);
/// emissor, destinatário, validade, nonce e e-mail verificado são conferidos.
fn claims(jwt: &str, client: &str, nonce: &str, now: i64) -> Option<Identity> {
    let payload = B64.decode(jwt.split('.').nth(1)?).ok()?;
    let c: Value = serde_json::from_slice(&payload).ok()?;
    let ok = matches!(c["iss"].as_str(), Some("https://accounts.google.com" | "accounts.google.com"))
        && c["aud"] == client
        && c["nonce"] == nonce
        && c["exp"].as_i64()? * 1000 > now
        && c["email_verified"] == true;
    let email = c["email"].as_str()?.to_lowercase();
    ok.then(|| Identity {
        sub: c["sub"].as_str().unwrap_or_default().to_string(),
        name: c["given_name"].as_str().or(c["name"].as_str()).unwrap_or(&email).chars().take(40).collect(),
        email,
    })
    .filter(|i| !i.sub.is_empty())
}

/// Passe para a sala de jogos: o jogo confere a assinatura e só então deixa sentar.
/// Formato: base64url(JSON) + "." + base64url(HMAC-SHA256 dessa primeira parte).
pub fn game_pass(secret: &str, data: &Value) -> String {
    use hmac::{Hmac, Mac};
    let body = B64.encode(data.to_string());
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("aceita qualquer tamanho");
    mac.update(body.as_bytes());
    format!("{body}.{}", B64.encode(mac.finalize().into_bytes()))
}

/// Apelido curto da conta na sala de jogos (FNV-1a em base 36); o app.js faz a mesma conta em `orbId`.
pub fn game_id(key: &str) -> String {
    let mut h = format!("orb:{key}").chars().fold(0xcbf29ce484222325u64, |h, c| (h ^ c as u64).wrapping_mul(0x100000001b3));
    let mut out = Vec::new();
    while h > 0 {
        out.push(char::from_digit((h % 36) as u32, 36).unwrap_or('0'));
        h /= 36;
    }
    out.iter().rev().collect()
}

/// Senha temporária do coturn (`use-auth-secret`): HMAC-SHA1 do usuário, que é a hora em que ela vence.
pub fn relay_pass(secret: &str, until: i64) -> (String, String) {
    use hmac::{Hmac, Mac};
    let user = format!("{until}:orbital");
    let mut mac = Hmac::<sha1::Sha1>::new_from_slice(secret.as_bytes()).expect("aceita qualquer tamanho");
    mac.update(user.as_bytes());
    let pass = base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes());
    (user, pass)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn jwt(change: impl Fn(&mut Value)) -> String {
        let mut c = json!({ "iss": "https://accounts.google.com", "aud": "app", "nonce": "n", "exp": 100,
            "email_verified": true, "email": "Ana@Example.com", "sub": "1", "given_name": "Ana" });
        change(&mut c);
        format!("x.{}.y", B64.encode(c.to_string()))
    }

    #[test]
    fn aceita_so_token_valido() {
        assert_eq!(claims(&jwt(|_| {}), "app", "n", 0).unwrap().email, "ana@example.com");
        for (campo, valor) in [
            ("iss", json!("https://mau.example")), ("aud", json!("outro")), ("nonce", json!("velho")),
            ("exp", json!(0)), ("email_verified", json!(false)), ("sub", json!("")),
        ] {
            assert!(claims(&jwt(|c| c[campo] = valor.clone()), "app", "n", 1).is_none(), "{campo}");
        }
    }

    #[test]
    fn passe_do_jogo() {
        // os mesmos valores são conferidos em saru-mesa/tests/servidor.test.js
        let p = game_pass("segredo", &json!({ "s": "orb-s1" }));
        assert_eq!(p, "eyJzIjoib3JiLXMxIn0.Kl2zN2_V7NZtGqnqpf8u4e-S9ptV4agtA-xrav3ZKhI");
        assert_ne!(p, game_pass("outro", &json!({ "s": "orb-s1" })));
        assert_eq!(game_id("u1"), "y03r22ea9kaa");
    }

    #[test]
    fn bilhete_so_abre_no_aparelho_que_pediu() {
        let segredo = random();
        assert!(is_challenge(&hash(&segredo)));
        for ruim in ["", "curto", &"a;".repeat(22)[..43]] {
            assert!(!is_challenge(ruim));
        }
        let t = Ticket::new(hash(&segredo), 7, 1000);
        assert!(t.opens(&segredo, 1000) && !t.opens("outro", 1000));
        assert!(!t.opens(&segredo, 1000 + 120_000));
    }

    #[test]
    fn state_preso_ao_navegador() {
        let g = Google { id: "a".into(), secret: "b".into(), base: "https://x".into() };
        let (url, cookie) = g.start();
        let state = cookie.split('.').next().unwrap();
        let (verifier, nonce) = started(&cookie, state).unwrap();
        assert!(url.contains(state) && url.contains(nonce) && url.contains(&hash(verifier)));
        assert!(!url.contains(verifier)); // só o hash vai para o Google
        assert_eq!(g.elsewhere("x"), None);
        assert_eq!(g.elsewhere("y").as_deref(), Some("https://x/auth/google"));
        for (c, s) in [("", ""), (&*cookie, "outro"), ("..", ""), (state, state)] {
            assert!(started(c, s).is_none());
        }
    }
}
