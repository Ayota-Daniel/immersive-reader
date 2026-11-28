//! La bibliothèque : une fiche par livre (nom, taille, emplacement, couverture, progression).
//!
//! Avant : IndexedDB dans le navigateur, avec chaque couverture stockée en data-URL (~30 Ko de texte
//! base64 par livre, relue en entier à chaque affichage). Maintenant : un fichier `library.json`
//! tenu en mémoire par Rust et réécrit en arrière-plan (au plus une fois toutes les 400 ms), et des
//! couvertures JPEG sur le disque, chargées à la demande par l'interface, par le serveur local (`<base>/cover/…`).

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Record {
    /// « nom|taille » : reconnaît un même livre même s'il a été déplacé.
    pub key: String,
    pub name: String,
    pub size: u64,
    pub title: String,
    pub path: Option<String>,
    /// Nom du fichier de couverture dans `covers/` (avec un numéro de version pour le cache).
    pub thumb: Option<String>,
    pub page: u32,
    pub pages: u32,
    pub last: f64,
    pub added: f64,
    /// Série, résumé, genres, chapitres… lus dans le livre (None : pas encore lus).
    pub meta: Option<crate::books::meta::Meta>,
    /// Classement choisi par le lecteur : "" (automatique : à lire / en cours / terminé), "hold" (en pause), "dropped" (abandonné).
    pub status: String,
}

pub struct Library {
    dir: PathBuf,
    recs: Mutex<HashMap<String, Record>>,
    tx: Mutex<Sender<()>>,
}

/// FNV-1a 64 bits : nom de fichier stable pour la couverture d'un livre.
pub fn fnv(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

impl Library {
    pub fn open(dir: &Path) -> Arc<Library> {
        let _ = fs::create_dir_all(dir.join("covers"));
        let recs: HashMap<String, Record> = fs::read(dir.join("library.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Vec<Record>>(&b).ok())
            .unwrap_or_default()
            .into_iter()
            .map(|r| (r.key.clone(), r))
            .collect();
        let (tx, rx) = channel::<()>();
        let lib = Arc::new(Library { dir: dir.to_path_buf(), recs: Mutex::new(recs), tx: Mutex::new(tx) });
        // Écriture en arrière-plan : les changements rapprochés (progression pendant la lecture)
        // sont regroupés en une seule écriture.
        let weak = Arc::downgrade(&lib);
        std::thread::Builder::new()
            .name("library-writer".into())
            .spawn(move || {
                while rx.recv().is_ok() {
                    std::thread::sleep(Duration::from_millis(400));
                    while rx.try_recv().is_ok() {}
                    match weak.upgrade() {
                        Some(l) => l.flush(),
                        None => break,
                    }
                }
            })
            .ok();
        lib
    }

    pub fn covers_dir(&self) -> PathBuf {
        self.dir.join("covers")
    }

    pub fn all(&self) -> Vec<Record> {
        self.recs.lock().unwrap().values().cloned().collect()
    }

    pub fn get(&self, key: &str) -> Option<Record> {
        self.recs.lock().unwrap().get(key).cloned()
    }

    pub fn put(&self, rec: Record) {
        if rec.key.is_empty() {
            return;
        }
        let changed = {
            let mut m = self.recs.lock().unwrap();
            let old = m.insert(rec.key.clone(), rec.clone());
            old.as_ref() != Some(&rec)
        };
        if changed {
            let _ = self.tx.lock().unwrap().send(());
        }
    }

    /// Modifie une fiche existante sous le verrou (évite d'écraser un changement fait entre-temps).
    pub fn update(&self, key: &str, f: impl FnOnce(&mut Record)) -> Option<Record> {
        let out = {
            let mut m = self.recs.lock().unwrap();
            let r = m.get_mut(key)?;
            f(r);
            r.clone()
        };
        let _ = self.tx.lock().unwrap().send(());
        Some(out)
    }

    pub fn delete(&self, key: &str) {
        let removed = self.recs.lock().unwrap().remove(key);
        if let Some(r) = removed {
            if let Some(t) = r.thumb {
                let file = t.split('?').next().unwrap_or("").to_string();
                let _ = fs::remove_file(self.covers_dir().join(file));
            }
            let _ = self.tx.lock().unwrap().send(());
        }
    }

    /// Écrit la bibliothèque sur le disque (fichier temporaire puis renommage : jamais de fichier à moitié écrit).
    pub fn flush(&self) {
        let mut list = self.all();
        list.sort_by(|a, b| a.key.cmp(&b.key));
        let Ok(json) = serde_json::to_vec(&list) else { return };
        let tmp = self.dir.join("library.json.tmp");
        if fs::write(&tmp, json).is_ok() {
            let _ = fs::rename(&tmp, self.dir.join("library.json"));
        }
    }

    /// Enregistre une couverture et renvoie le nom à mettre dans la fiche.
    pub fn save_cover(&self, key: &str, jpeg: &[u8]) -> Option<String> {
        let file = format!("{:016x}.jpg", fnv(key));
        fs::write(self.covers_dir().join(&file), jpeg).ok()?;
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        Some(format!("{file}?{stamp}"))
    }

    /// Lit une couverture (le nom est vérifié : 16 chiffres hexadécimaux + .jpg, rien d'autre).
    pub fn read_cover(&self, name: &str) -> Option<Vec<u8>> {
        let ok = name.len() == 20 && name.ends_with(".jpg") && name[..16].bytes().all(|c| c.is_ascii_hexdigit());
        if !ok {
            return None;
        }
        fs::read(self.covers_dir().join(name)).ok()
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Found {
    pub path: String,
    pub name: String,
    pub size: u64,
}

pub fn is_book_name(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    [".pdf", ".cbz", ".zip", ".cbr", ".rar"].iter().any(|e| n.ends_with(e))
}

/// Tous les PDF/CBZ/CBR d’un dossier et de ses sous-dossiers (5 niveaux, 5000 fichiers au plus).
pub fn scan_folder(dir: &Path) -> Vec<Found> {
    let mut out = Vec::new();
    let walker = walkdir::WalkDir::new(dir).max_depth(6).follow_links(false).into_iter().filter_entry(|e| {
        let n = e.file_name().to_string_lossy();
        e.depth() == 0 || !(n.starts_with('.') || n == "__MACOSX")
    });
    for e in walker.flatten() {
        if out.len() >= 5000 {
            break;
        }
        if e.file_type().is_dir() {
            continue;
        }
        let name = e.file_name().to_string_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if ![".pdf", ".cbz", ".cbr"].iter().any(|e| lower.ends_with(e)) {
            continue;
        }
        // fs::metadata suit les liens symboliques : un livre « lien » vers un autre disque est accepté
        // (les dossiers liés, eux, ne sont pas parcourus : pas de boucle possible).
        if let Ok(m) = fs::metadata(e.path()) {
            if m.is_file() {
                out.push(Found { path: e.path().to_string_lossy().into_owned(), name, size: m.len() });
            }
        }
    }
    out
}

/// Fiche d'un fichier du disque (ou rien s'il n'existe pas / n'est pas un livre).
pub fn stat_book(path: &str) -> Option<Found> {
    let p = Path::new(path);
    let name = p.file_name()?.to_string_lossy().into_owned();
    if !is_book_name(&name) {
        return None;
    }
    let m = fs::metadata(p).ok()?;
    m.is_file().then(|| Found { path: path.to_string(), name, size: m.len() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persists_records_and_covers() {
        let d = tempfile::tempdir().unwrap();
        {
            let lib = Library::open(d.path());
            lib.put(Record { key: "a.cbz|10".into(), name: "a.cbz".into(), size: 10, title: "a".into(), ..Default::default() });
            let t = lib.save_cover("a.cbz|10", b"jpegdata").unwrap();
            lib.update("a.cbz|10", |r| { r.thumb = Some(t.clone()); r.page = 7; });
            let file = t.split('?').next().unwrap();
            assert_eq!(lib.read_cover(file).unwrap(), b"jpegdata");
            assert!(lib.read_cover("../library.json").is_none());
            lib.flush();
        }
        let lib = Library::open(d.path());
        let r = lib.get("a.cbz|10").unwrap();
        assert_eq!(r.page, 7);
        lib.delete("a.cbz|10");
        assert!(lib.all().is_empty());
        assert!(fs::read_dir(lib.covers_dir()).unwrap().next().is_none(), "cover file removed with its record");
    }

    #[test]
    fn scans_books_skipping_hidden() {
        let d = tempfile::tempdir().unwrap();
        fs::create_dir_all(d.path().join("serie/.cache")).unwrap();
        fs::write(d.path().join("serie/T01.cbz"), b"x").unwrap();
        fs::write(d.path().join("serie/.cache/T02.cbz"), b"x").unwrap();
        fs::write(d.path().join("doc.PDF"), b"x").unwrap();
        fs::write(d.path().join("archive.zip"), b"x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(d.path().join("serie/T01.cbz"), d.path().join("lien.cbz")).unwrap();
        let mut names: Vec<_> = scan_folder(d.path()).into_iter().map(|f| f.name).collect();
        names.sort();
        #[cfg(unix)]
        assert_eq!(names, ["T01.cbz", "doc.PDF", "lien.cbz"]);
        #[cfg(not(unix))]
        assert_eq!(names, ["T01.cbz", "doc.PDF"]);
    }
}
