//! Immersive Reader — l'application de bureau (Tauri). Remplace l'ancien processus principal Electron.
//!
//! La page (dossier `src/`) ne touche jamais au disque : elle appelle les quelques commandes
//! ci-dessous. Elles ouvrent les livres, rendent les pages (en parallèle, hors du fil de
//! l'interface), tiennent la bibliothèque et ouvrent les fenêtres natives.
//!
//! Auto-test : `IMMERSIVE_SMOKE=<dossier> immersive-reader [livre]` ouvre un livre, tourne des pages, mesure la
//! fluidité, écrit `<dossier>/result.json` et quitte. Le profil (bibliothèque, réglages) est alors
//! séparé : la vraie bibliothèque n'est jamais touchée.

pub mod books;
pub mod library;
pub mod pageserver;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use books::{Book, BookInfo};
use library::{Found, Library, Record};
use serde::Serialize;
use tauri::{Emitter, Manager, State};

struct AppState {
    books: pageserver::Books,
    /// Adresse du serveur de pages (http://127.0.0.1:<port>/<jeton>/).
    page_base: String,
    next: AtomicU32,
    lib: Arc<Library>,
    /// Livre demandé (ligne de commande) avant que la page soit prête.
    pending: Mutex<Option<String>>,
    smoke: Option<PathBuf>,
}

/// Exécute un travail lourd hors des fils de l'interface et des commandes.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

/* ----- Livres ----- */

#[tauri::command]
async fn open_book(state: State<'_, AppState>, path: String) -> Result<BookInfo, String> {
    let book = blocking(move || Book::open(Path::new(&path))).await?.map_err(|e| e.code.to_string())?;
    let id = state.next.fetch_add(1, Ordering::Relaxed);
    let book = Arc::new(book);
    let b2 = book.clone();
    let info = blocking(move || b2.info(id)).await?;
    state.books.lock().unwrap().insert(id, book);
    Ok(info)
}

#[tauri::command]
fn close_book(state: State<'_, AppState>, id: u32) {
    state.books.lock().unwrap().remove(&id);
}

/* ----- Protocole reader:// : les couvertures de la bibliothèque (petits JPEG) -----
     reader://localhost/cover/<fichier>.jpg
   Les pages, elles, passent par le serveur local (pageserver.rs) : voir pourquoi en tête de ce fichier. */

/// Adresse de base des pages, pour la vue 3D.
#[tauri::command]
fn page_base(state: State<'_, AppState>) -> String {
    state.page_base.clone()
}

fn respond(status: u16, ctype: &str, body: Vec<u8>) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", ctype)
        .header("Access-Control-Allow-Origin", "*")
        .header("Cache-Control", if status == 200 && ctype == "image/jpeg" { "max-age=31536000, immutable" } else { "no-store" })
        .body(body)
        .unwrap()
}

fn serve_reader(app: &tauri::AppHandle, uri: &tauri::http::Uri) -> tauri::http::Response<Vec<u8>> {
    let state = app.state::<AppState>();
    let path = uri.path();
    if let Some(name) = path.strip_prefix("/cover/") {
        return match state.lib.read_cover(name) {
            Some(bytes) => respond(200, "image/jpeg", bytes),
            None => respond(404, "text/plain", b"missing".to_vec()),
        };
    }
    respond(404, "text/plain", b"not-found".to_vec())
}

#[derive(Serialize)]
struct CoverOut {
    thumb: String,
    pages: u32,
    meta: books::meta::Meta,
}

/// Fabrique la couverture d'un livre de la bibliothèque (le livre est refermé aussitôt).
#[tauri::command]
async fn make_cover(state: State<'_, AppState>, key: String, path: String) -> Result<CoverOut, String> {
    let lib = state.lib.clone();
    blocking(move || {
        let book = Book::open(Path::new(&path)).map_err(|e| e.code.to_string())?;
        let jpeg = book.cover_jpeg(300).map_err(|e| e.code.to_string())?;
        let thumb = lib.save_cover(&key, &jpeg).ok_or("cover")?;
        let pages = book.pages as u32;
        let meta = book.meta();
        let (t2, m2) = (thumb.clone(), meta.clone());
        lib.update(&key, move |r| {
            r.thumb = Some(t2);
            r.meta = Some(m2);
            if r.pages == 0 {
                r.pages = pages;
            }
        });
        Ok(CoverOut { thumb, pages, meta })
    })
    .await?
}

/* ----- Bibliothèque ----- */

#[tauri::command]
fn library_all(state: State<'_, AppState>) -> Vec<Record> {
    state.lib.all()
}
#[tauri::command]
fn library_put(state: State<'_, AppState>, rec: Record) {
    // La couverture est gérée par Rust : on ne laisse pas une ancienne copie de la fiche l'effacer.
    let old = state.lib.get(&rec.key);
    let mut rec = rec;
    if let Some(old) = old {
        if rec.thumb.is_none() {
            rec.thumb = old.thumb;
        }
        if rec.meta.is_none() {
            rec.meta = old.meta;
        }
    }
    state.lib.put(rec);
}
/// Lit les informations d'un livre déjà dans la bibliothèque (fiches créées avant cette version).
#[tauri::command]
async fn book_meta(state: State<'_, AppState>, key: String, path: String) -> Result<books::meta::Meta, String> {
    let lib = state.lib.clone();
    blocking(move || {
        let book = Book::open(Path::new(&path)).map_err(|e| e.code.to_string())?;
        let meta = book.meta();
        let m2 = meta.clone();
        lib.update(&key, move |r| r.meta = Some(m2));
        Ok(meta)
    })
    .await?
}

#[tauri::command]
fn library_delete(state: State<'_, AppState>, key: String) {
    state.lib.delete(&key);
}
#[tauri::command]
fn stat_book(path: String) -> Option<Found> {
    library::stat_book(&path)
}
#[tauri::command]
async fn scan_folder(dir: String) -> Result<Vec<Found>, String> {
    blocking(move || library::scan_folder(Path::new(&dir))).await
}

/* ----- Fenêtres natives ----- */

#[tauri::command]
async fn pick_books(window: tauri::WebviewWindow) -> Result<Vec<Found>, String> {
    use tauri_plugin_dialog::DialogExt;
    blocking(move || {
        let files = window.dialog().file().set_parent(&window).add_filter("PDF, CBZ", &["pdf", "cbz", "zip", "PDF", "CBZ"]).blocking_pick_files();
        files
            .unwrap_or_default()
            .into_iter()
            .filter_map(|f| f.into_path().ok())
            .filter_map(|p| library::stat_book(&p.to_string_lossy()))
            .collect()
    })
    .await
}

#[tauri::command]
async fn pick_folder(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    blocking(move || {
        window.dialog().file().set_parent(&window).blocking_pick_folder().and_then(|f| f.into_path().ok()).map(|p| p.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
fn toggle_fullscreen(window: tauri::WebviewWindow) -> Result<bool, String> {
    let full = !window.is_fullscreen().map_err(|e| e.to_string())?;
    window.set_fullscreen(full).map_err(|e| e.to_string())?;
    Ok(full)
}

/// La page est prête : elle récupère le livre éventuellement transmis par la ligne de commande.
#[tauri::command]
fn take_pending(state: State<'_, AppState>) -> Option<String> {
    state.pending.lock().unwrap().take()
}

/* ----- Auto-test ----- */

/// Mode auto-test : None, ou { idle, library }.
///   IMMERSIVE_SMOKE_IDLE=<s>        rester immobile (mesure de la consommation au repos) ;
///   IMMERSIVE_SMOKE_LIBRARY=<dossier> tester la bibliothèque (parcours du dossier, couvertures, vues, ouverture).
#[tauri::command]
fn smoke_config(state: State<'_, AppState>) -> Option<serde_json::Value> {
    state.smoke.as_ref()?;
    let idle: f64 = std::env::var("IMMERSIVE_SMOKE_IDLE").ok().and_then(|v| v.parse().ok()).unwrap_or(0.0);
    let library = std::env::var("IMMERSIVE_SMOKE_LIBRARY").ok();
    Some(serde_json::json!({ "idle": idle, "library": library }))
}

#[tauri::command]
fn smoke_report(app: tauri::AppHandle, state: State<'_, AppState>, report: serde_json::Value) {
    if let Some(dir) = &state.smoke {
        let _ = std::fs::create_dir_all(dir);
        let _ = std::fs::write(dir.join("result.json"), serde_json::to_vec_pretty(&report).unwrap_or_default());
        state.lib.flush();
        app.exit(0);
    }
}

/// Auto-test : capture d'écran de la fenêtre (Hyprland + grim), enregistrée dans le dossier de test.
/// Sans effet hors auto-test ou si ces outils manquent.
#[tauri::command]
async fn smoke_shot(state: State<'_, AppState>, name: String) -> Result<(), String> {
    let Some(dir) = state.smoke.clone() else { return Ok(()) };
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("bad name".into());
    }
    blocking(move || {
        let pid = std::process::id() as i64;
        let out = std::process::Command::new("hyprctl").args(["clients", "-j"]).output().ok()?;
        let clients: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
        let c = clients.as_array()?.iter().find(|c| c["pid"].as_i64() == Some(pid))?;
        let geom = format!("{},{} {}x{}", c["at"][0], c["at"][1], c["size"][0], c["size"][1]);
        std::process::Command::new("grim").args(["-g", &geom]).arg(dir.join(format!("{name}.png"))).status().ok()
    })
    .await?;
    Ok(())
}

/// Auto-test : fenêtre flottante d'une taille donnée (IMMERSIVE_SMOKE_SIZE=1480x960), pour des captures comparables.
fn smoke_window_size(size: &str) {
    let Some((w, h)) = size.split_once('x') else { return };
    let (Ok(w), Ok(h)) = (w.parse::<u32>(), h.parse::<u32>()) else { return };
    let pid = std::process::id() as i64;
    for _ in 0..40 {
        std::thread::sleep(std::time::Duration::from_millis(100));
        let Ok(out) = std::process::Command::new("hyprctl").args(["clients", "-j"]).output() else { return };
        let Ok(clients) = serde_json::from_slice::<serde_json::Value>(&out.stdout) else { continue };
        let Some(addr) = clients.as_array().and_then(|a| a.iter().find(|c| c["pid"].as_i64() == Some(pid))).and_then(|c| c["address"].as_str().map(String::from)) else { continue };
        for lua in [
            format!("hl.dispatch(hl.dsp.window.float({{ action = 'enable', window = 'address:{addr}' }}))"),
            format!("hl.dispatch(hl.dsp.window.resize({{ x = {w}, y = {h}, exact = true, window = 'address:{addr}' }}))"),
            format!("hl.dispatch(hl.dsp.window.move({{ x = 40, y = 40, exact = true, window = 'address:{addr}' }}))"),
        ] {
            let _ = std::process::Command::new("hyprctl").args(["eval", &lua]).output();
        }
        return;
    }
}

/// Cherche un livre dans la ligne de commande (c'est ainsi que le système transmet un fichier double-cliqué).
fn book_from_args(args: &[String], cwd: &Path) -> Option<String> {
    args.iter().skip(1).filter(|a| !a.starts_with('-') && library::is_book_name(a)).find_map(|a| {
        let p = if Path::new(a).is_absolute() { PathBuf::from(a) } else { cwd.join(a) };
        p.is_file().then(|| p.to_string_lossy().into_owned())
    })
}

/// L'application s'appelait « Folio » : sa bibliothèque (fiches et couvertures) est reprise une fois.
fn migrate_from_folio(data: &Path) {
    let Some(old) = data.parent().map(|p| p.join("app.folio.reader")) else { return };
    if data.join("library.json").exists() || !old.join("library.json").is_file() {
        return;
    }
    let _ = std::fs::create_dir_all(data.join("covers"));
    if let Ok(dir) = std::fs::read_dir(old.join("covers")) {
        for e in dir.flatten() {
            let _ = std::fs::copy(e.path(), data.join("covers").join(e.file_name()));
        }
    }
    let _ = std::fs::copy(old.join("library.json"), data.join("library.json"));
}

pub fn run() {
    let smoke = std::env::var_os("IMMERSIVE_SMOKE").map(PathBuf::from);
    let args: Vec<String> = std::env::args().collect();
    let cwd = std::env::current_dir().unwrap_or_default();
    let pending = book_from_args(&args, &cwd);

    tauri::Builder::default()
        // Une seule instance : rouvrir un livre alors qu’Immersive Reader tourne l'ouvre dans la fenêtre existante.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
            if let Some(p) = book_from_args(&argv, Path::new(&cwd)) {
                let _ = app.emit_to("main", "open-path", p);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        // Couvertures : lues sur un fil de travail, jamais sur celui de l'interface.
        .register_asynchronous_uri_scheme_protocol("reader", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            let uri = req.uri().clone();
            tauri::async_runtime::spawn_blocking(move || responder.respond(serve_reader(&app, &uri)));
        })
        .setup(move |app| {
            let data = match &smoke {
                Some(dir) => dir.join("profile"),
                None => app.path().app_data_dir()?,
            };
            std::fs::create_dir_all(&data)?;
            if smoke.is_none() {
                migrate_from_folio(&data);
            }
            let lib = Library::open(&data);
            let books: pageserver::Books = Arc::new(Mutex::new(HashMap::new()));
            let server = pageserver::PageServer::start(books.clone())?;
            app.manage(AppState { books, page_base: server.base, next: AtomicU32::new(1), lib, pending: Mutex::new(pending), smoke: smoke.clone() });

            let mut win = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
                .title("Immersive Reader")
                .inner_size(1360.0, 900.0)
                .min_inner_size(760.0, 540.0)
                .background_color(tauri::window::Color(0x2a, 0x1a, 0x12, 0xff));
            if let (Some(_), Ok(size)) = (&smoke, std::env::var("IMMERSIVE_SMOKE_SIZE")) {
                std::thread::spawn(move || smoke_window_size(&size));
            }
            if smoke.is_some() {
                // Profil séparé pour l'auto-test (réglages, stockage de la page).
                win = win.data_directory(data.join("webview")).focused(false);
            }
            win.build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_book,
            close_book,
            page_base,
            make_cover,
            library_all,
            library_put,
            library_delete,
            book_meta,
            stat_book,
            scan_folder,
            pick_books,
            pick_folder,
            toggle_fullscreen,
            take_pending,
            smoke_config,
            smoke_report,
            smoke_shot
        ])
        .build(tauri::generate_context!())
        .expect("error while building Immersive Reader")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                // Dernière écriture de la bibliothèque avant de quitter.
                app.state::<AppState>().lib.flush();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_book_in_args() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("t.cbz"), b"x").unwrap();
        let args = vec!["immersive-reader".to_string(), "--flag".into(), "t.cbz".into()];
        assert_eq!(book_from_args(&args, d.path()), Some(d.path().join("t.cbz").to_string_lossy().into_owned()));
        assert_eq!(book_from_args(&["immersive-reader".into(), "missing.pdf".into()], d.path()), None);
    }
}
