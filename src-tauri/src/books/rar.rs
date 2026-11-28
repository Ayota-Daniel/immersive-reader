//! Archives RAR (CBR, et les CBZ qui sont en réalité des RAR — fréquent sur les canaux de partage).
//!
//! La bibliothèque unrar (celle de RARLAB, compilée avec l'application) ne lit une archive que d'un bout
//! à l'autre. Pour une archive « normale », sauter un fichier est un simple déplacement dans le fichier :
//! chaque page est relue à la demande. Pour une archive « solide » (tout compressé d'un seul bloc), sauter
//! oblige à tout décompresser jusque-là : les images sont alors extraites en une passe et gardées en mémoire.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use super::BookError;

pub struct RarSource {
    path: PathBuf,
    pub names: Vec<String>,
    pub comic: Option<String>,
    solid: bool,
    cache: Mutex<HashMap<String, Arc<Vec<u8>>>>,
}

fn name_of(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

impl RarSource {
    /// Liste les fichiers (sans rien décompresser). `keep` choisit les pages, `comic` repère ComicInfo.xml.
    pub fn open(path: &Path, keep: impl Fn(&str) -> bool) -> Result<RarSource, BookError> {
        let bad = |_| BookError::new("bad-rar");
        let list = unrar::Archive::new(path).open_for_listing().map_err(bad)?;
        if list.has_encrypted_headers() {
            return Err(BookError::new("encrypted"));
        }
        let solid = list.is_solid();
        let (mut names, mut comic) = (Vec::new(), None);
        for e in list {
            let e = e.map_err(bad)?;
            if !e.is_file() || e.is_encrypted() || e.is_split() {
                continue;
            }
            let n = name_of(&e.filename);
            if keep(&n) {
                names.push(n);
            } else if comic.is_none() && n.rsplit('/').next().is_some_and(|b| b.eq_ignore_ascii_case("comicinfo.xml")) {
                comic = Some(n);
            }
        }
        Ok(RarSource { path: path.to_path_buf(), names, comic, solid, cache: Mutex::new(HashMap::new()) })
    }

    /// Contenu d'un fichier de l'archive.
    pub fn read(&self, name: &str) -> Result<Arc<Vec<u8>>, BookError> {
        if let Some(b) = self.cache.lock().unwrap().get(name) {
            return Ok(b.clone());
        }
        let bad = |_| BookError::new("bad-rar");
        let mut arc = unrar::Archive::new(&self.path).open_for_processing().map_err(bad)?;
        let mut found = None;
        while let Some(h) = arc.read_header().map_err(bad)? {
            let n = name_of(&h.entry().filename);
            // Archive solide : on garde au passage toutes les pages et ComicInfo.xml.
            let wanted = n == name || (self.solid && (self.names.contains(&n) || self.comic.as_deref() == Some(n.as_str())));
            arc = if wanted && h.entry().is_file() {
                let (data, next) = h.read().map_err(bad)?;
                let data = Arc::new(data);
                if n == name {
                    found = Some(data.clone());
                }
                if self.solid {
                    self.cache.lock().unwrap().insert(n, data);
                }
                if found.is_some() && !self.solid {
                    break;
                }
                next
            } else {
                h.skip().map_err(bad)?
            };
        }
        found.ok_or(BookError::new("bad-rar"))
    }
}
