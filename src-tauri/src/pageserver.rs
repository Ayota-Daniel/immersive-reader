//! Petit serveur HTTP local qui livre les pages à la vue 3D.
//!
//! Pourquoi pas l'IPC de Tauri ou un protocole maison (`reader://`) ? Sous Linux, WebKitGTK lit la réponse de
//! ces protocoles par petits morceaux sur le fil principal du processus de l'application : pour les
//! ~8 Mo de pixels d'une page, cela coûtait ~250 ms et bloquait l'affichage (images de 130 ms).
//! Une requête HTTP est reçue par le processus réseau de WebKit, par gros blocs, sans passer par ce fil.
//!
//! Sécurité : le serveur n'écoute que sur 127.0.0.1, sur un port choisi par le système, et ne répond
//! qu'aux adresses qui commencent par un jeton aléatoire de 128 bits connu de la seule page.
//!   GET /<jeton>/page/<livre>/<page>?w=<largeur>&h=<hauteur>  → 8 octets (largeur, hauteur) + RGBA
//!   GET /<jeton>/cover/<fichier>.jpg                             → couverture de la bibliothèque
//!
//! Les couvertures passent aussi par ici : une même adresse http marche dans l'application construite
//! (page en tauri://) comme sous `npm run dev` (page en http://127.0.0.1:1430), où un protocole maison
//! est bloqué. En développement (build de debug), l'origine du serveur de développement est acceptée.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::books::Book;
use crate::library::Library;

pub type Books = Arc<Mutex<HashMap<u32, Arc<Book>>>>;

pub struct PageServer {
    pub base: String,
}

/// Jeton aléatoire (lu dans /dev/urandom, ou à défaut dérivé de l'horloge et de l'adresse d'une pile).
fn token() -> String {
    let mut b = [0u8; 16];
    let ok = std::fs::File::open("/dev/urandom").and_then(|mut f| std::io::Read::read_exact(&mut f, &mut b)).is_ok();
    if !ok {
        // RandomState est initialisé avec des clés aléatoires par la bibliothèque standard.
        use std::hash::{BuildHasher, Hasher};
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        for (i, chunk) in b.chunks_mut(8).enumerate() {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u128(now);
            h.write_usize(i);
            chunk.copy_from_slice(&h.finish().to_le_bytes());
        }
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

impl PageServer {
    pub fn start(books: Books, lib: Arc<Library>) -> std::io::Result<PageServer> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        let tok = token();
        let prefix = format!("/{tok}/");
        std::thread::Builder::new().name("page-server".into()).spawn(move || {
            for stream in listener.incoming().flatten() {
                let (books, lib, prefix) = (books.clone(), lib.clone(), prefix.clone());
                // Une connexion = un fil : les pages se rendent en parallèle.
                let _ = std::thread::Builder::new().name("page".into()).spawn(move || handle(stream, &books, &lib, &prefix));
            }
        })?;
        Ok(PageServer { base: format!("http://127.0.0.1:{port}/{tok}/") })
    }
}

fn handle(stream: TcpStream, books: &Books, lib: &Arc<Library>, prefix: &str) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut out = stream;
    // Plusieurs requêtes peuvent passer par la même connexion (keep-alive).
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        // On ignore les en-têtes de la requête (la ligne vide termine la requête : pas de corps en GET).
        let mut origin_ok = true;
        loop {
            let mut h = String::new();
            if reader.read_line(&mut h).unwrap_or(0) == 0 {
                return;
            }
            if h == "\r\n" || h == "\n" {
                break;
            }
            let lower = h.to_ascii_lowercase();
            // Refuse les pages web ordinaires (seule la page de l'application a le droit de demander).
            if let Some(o) = lower.strip_prefix("origin:") {
                let o = o.trim();
                origin_ok = origin_allowed(o);
            }
        }
        let mut parts = line.split_whitespace();
        let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        let (status, ctype, body): (u16, &str, Vec<u8>) = if method == "OPTIONS" {
            (204, "text/plain", Vec::new())
        } else if method != "GET" || !origin_ok {
            (403, "text/plain", b"forbidden".to_vec())
        } else {
            match target.strip_prefix(prefix) {
                Some(rest) => serve(rest, books, lib),
                None => (404, "text/plain", b"not-found".to_vec()),
            }
        };
        let reason = match status {
            200 => "OK",
            204 => "No Content",
            400 => "Bad Request",
            403 => "Forbidden",
            404 => "Not Found",
            410 => "Gone",
            _ => "Error",
        };
        // Une couverture ne change jamais sous le même nom (?<date> change à chaque nouvelle version).
        let cache = if status == 200 && ctype == "image/jpeg" { "max-age=31536000, immutable" } else { "no-store" };
        let head = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: {cache}\r\nConnection: keep-alive\r\n\r\n",
            body.len()
        );
        if out.write_all(head.as_bytes()).and_then(|_| out.write_all(&body)).and_then(|_| out.flush()).is_err() {
            return;
        }
    }
}

/// La page de l'application (tauri://, ou http://tauri.localhost sous Windows) ; en développement,
/// aussi le serveur de `tauri dev` (http://127.0.0.1:1430 ou localhost).
fn origin_allowed(o: &str) -> bool {
    if matches!(o, "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost" | "null") {
        return true;
    }
    cfg!(debug_assertions) && (o.starts_with("http://127.0.0.1:") || o.starts_with("http://localhost:"))
}

fn param(q: &str, key: &str) -> Option<usize> {
    q.split('&').find_map(|kv| kv.strip_prefix(key)?.strip_prefix('=')?.parse().ok())
}

fn serve(rest: &str, books: &Books, lib: &Library) -> (u16, &'static str, Vec<u8>) {
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    if let Some(name) = path.strip_prefix("cover/") {
        return match lib.read_cover(name) {
            Some(bytes) => (200, "image/jpeg", bytes),
            None => (404, "text/plain", b"missing".to_vec()),
        };
    }
    let mut it = path.split('/');
    if it.next() != Some("page") {
        return (404, "text/plain", b"not-found".to_vec());
    }
    let (Some(id), Some(index)) = (it.next().and_then(|v| v.parse::<u32>().ok()), it.next().and_then(|v| v.parse::<usize>().ok())) else {
        return (400, "text/plain", b"bad-request".to_vec());
    };
    let (w, h) = (param(query, "w").unwrap_or(1024), param(query, "h").unwrap_or(1448));
    let book = books.lock().unwrap().get(&id).cloned();
    let Some(book) = book else { return (410, "text/plain", b"closed".to_vec()) };
    let t0 = std::time::Instant::now();
    let out = book.render_texture(index, w, h);
    if std::env::var_os("IMMERSIVE_TRACE").is_some() {
        eprintln!("page {index} {w}x{h} rendered in {:.1} ms", t0.elapsed().as_secs_f64() * 1e3);
    }
    match out {
        Ok(bytes) => (200, "application/octet-stream", bytes),
        Err(e) => (500, "text/plain", e.code.as_bytes().to_vec()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn get(base: &str, path: &str, origin: &str) -> (String, Vec<u8>) {
        let url = base.strip_prefix("http://").unwrap();
        let (host, rest) = url.split_once('/').unwrap();
        let mut s = TcpStream::connect(host).unwrap();
        write!(s, "GET /{rest}{path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\nConnection: close\r\n\r\n").unwrap();
        let mut buf = Vec::new();
        let mut head = String::new();
        let mut r = BufReader::new(s);
        r.read_line(&mut head).unwrap();
        let mut len = 0;
        loop {
            let mut h = String::new();
            r.read_line(&mut h).unwrap();
            if h == "\r\n" {
                break;
            }
            if let Some(v) = h.to_ascii_lowercase().strip_prefix("content-length:") {
                len = v.trim().parse().unwrap();
            }
        }
        buf.resize(len, 0);
        r.read_exact(&mut buf).unwrap();
        (head, buf)
    }

    #[test]
    fn serves_pages_only_with_the_token_and_the_app_origin() {
        let books: Books = Arc::new(Mutex::new(HashMap::new()));
        let dir = tempfile::tempdir().unwrap();
        let srv = PageServer::start(books, Library::open(dir.path())).unwrap();
        assert!(srv.base.starts_with("http://127.0.0.1:"));
        let (head, body) = get(&srv.base, "page/9/0?w=10&h=10", "tauri://localhost");
        assert!(head.contains("410"), "{head}");
        assert_eq!(body, b"closed");
        let (head, _) = get(&srv.base, "page/9/0", "https://evil.example");
        assert!(head.contains("403"), "{head}");
        let wrong = srv.base.replace(&srv.base[srv.base.len() - 9..], "00000000/");
        let (head, _) = get(&wrong, "page/9/0", "tauri://localhost");
        assert!(head.contains("404"), "{head}");
        let (head, _) = get(&srv.base, "cover/0123456789abcdef.jpg", "tauri://localhost");
        assert!(head.contains("404"), "{head}");
        let (head, _) = get(&srv.base, "cover/../library.json", "tauri://localhost");
        assert!(head.contains("404"), "{head}");
    }
}
