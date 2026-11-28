//! Lecture d'une archive ZIP (CBZ) sans jamais la charger en entier.
//!
//! Structure (simplifiée) : [en-tête local + données 1] [en-tête local + données 2] … [répertoire central] [fin].
//! On lit d'abord l'enregistrement de fin (dans les ~64 derniers Ko), qui donne la position du
//! répertoire central ; celui-ci liste chaque fichier (nom, tailles, méthode, position). Chaque image
//! est ensuite extraite à la demande par une lecture positionnelle (`pread`) : plusieurs pages
//! peuvent donc être lues en parallèle sur le même fichier ouvert, sans verrou.

use std::fs::File;
use std::io::Read;

use super::BookError;

#[derive(Debug, Clone)]
pub struct Entry {
    pub name: String,
    pub method: u16,
    pub csize: u64,
    pub usize: u64,
    pub offset: u64,
    pub encrypted: bool,
}

/// Lecture positionnelle : ne déplace pas de curseur partagé, donc sûre depuis plusieurs fils.
pub fn read_at(file: &File, offset: u64, len: usize) -> std::io::Result<Vec<u8>> {
    let mut buf = vec![0u8; len];
    let mut done = 0;
    while done < len {
        #[cfg(unix)]
        let n = std::os::unix::fs::FileExt::read_at(file, &mut buf[done..], offset + done as u64)?;
        #[cfg(windows)]
        let n = std::os::windows::fs::FileExt::seek_read(file, &mut buf[done..], offset + done as u64)?;
        if n == 0 {
            break;
        }
        done += n;
    }
    buf.truncate(done);
    Ok(buf)
}

#[inline]
fn u16le(b: &[u8], i: usize) -> u16 {
    u16::from_le_bytes([b[i], b[i + 1]])
}
#[inline]
fn u32le(b: &[u8], i: usize) -> u32 {
    u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]])
}
#[inline]
fn u64le(b: &[u8], i: usize) -> u64 {
    let mut a = [0u8; 8];
    a.copy_from_slice(&b[i..i + 8]);
    u64::from_le_bytes(a)
}

/// Lit la liste des fichiers de l'archive (sans rien décompresser).
pub fn read_directory(file: &File, size: u64) -> Result<Vec<Entry>, BookError> {
    let bad = || BookError::new("bad-archive");
    let tail_len = size.min(65557 + 20);
    let tail = read_at(file, size - tail_len, tail_len as usize).map_err(|_| bad())?;
    if tail.len() < 22 {
        return Err(bad());
    }
    let eocd = (0..=tail.len() - 22).rev().find(|&i| u32le(&tail, i) == 0x0605_4b50).ok_or_else(bad)?;
    let mut cd_size = u32le(&tail, eocd + 12) as u64;
    let mut cd_offset = u32le(&tail, eocd + 16) as u64;
    if cd_offset == 0xffff_ffff || cd_size == 0xffff_ffff || u16le(&tail, eocd + 10) == 0xffff {
        // ZIP64 : le localisateur se trouve juste avant l'enregistrement de fin.
        if eocd >= 20 && u32le(&tail, eocd - 20) == 0x0706_4b50 {
            let at = u64le(&tail, eocd - 20 + 8);
            let z = read_at(file, at, 56).map_err(|_| bad())?;
            if z.len() >= 56 && u32le(&z, 0) == 0x0606_4b50 {
                cd_size = u64le(&z, 40);
                cd_offset = u64le(&z, 48);
            }
        }
    }
    if cd_offset.checked_add(cd_size).is_none_or(|end| end > size) {
        return Err(bad());
    }
    let cd = read_at(file, cd_offset, cd_size as usize).map_err(|_| bad())?;
    let mut entries = Vec::new();
    let mut p = 0usize;
    while p + 46 <= cd.len() && u32le(&cd, p) == 0x0201_4b50 {
        let flags = u16le(&cd, p + 8);
        let method = u16le(&cd, p + 10);
        let mut csize = u32le(&cd, p + 20) as u64;
        let mut usize_ = u32le(&cd, p + 24) as u64;
        let nlen = u16le(&cd, p + 28) as usize;
        let elen = u16le(&cd, p + 30) as usize;
        let clen = u16le(&cd, p + 32) as usize;
        let mut offset = u32le(&cd, p + 42) as u64;
        if p + 46 + nlen + elen > cd.len() {
            break;
        }
        let raw_name = &cd[p + 46..p + 46 + nlen];
        // Bit 11 = nom en UTF-8 ; sinon CP437, mais en pratique les noms de pages sont en ASCII.
        let name = String::from_utf8_lossy(raw_name).into_owned();
        let mut e = p + 46 + nlen;
        let e_end = e + elen;
        while e + 4 <= e_end {
            let id = u16le(&cd, e);
            let len = u16le(&cd, e + 2) as usize;
            if id == 1 {
                // Champ extra ZIP64 : vraies tailles/positions sur 64 bits, dans cet ordre.
                let mut q = e + 4;
                if usize_ == 0xffff_ffff && q + 8 <= e_end {
                    usize_ = u64le(&cd, q);
                    q += 8;
                }
                if csize == 0xffff_ffff && q + 8 <= e_end {
                    csize = u64le(&cd, q);
                    q += 8;
                }
                if offset == 0xffff_ffff && q + 8 <= e_end {
                    offset = u64le(&cd, q);
                }
            }
            e += 4 + len;
        }
        entries.push(Entry { name, method, csize, usize: usize_, offset, encrypted: flags & 1 != 0 });
        p += 46 + nlen + elen + clen;
    }
    Ok(entries)
}

/// Extrait un fichier de l'archive (décompressé si besoin).
pub fn read_entry(file: &File, entry: &Entry) -> Result<Vec<u8>, BookError> {
    let bad = || BookError::new("bad-entry");
    // En-tête local (30 octets + nom + extra) et données, lus si possible en une seule fois.
    const GUESS: usize = 30 + 512;
    let want = GUESS + entry.csize as usize;
    let mut buf = read_at(file, entry.offset, want).map_err(|_| bad())?;
    if buf.len() < 30 || u32le(&buf, 0) != 0x0403_4b50 {
        return Err(bad());
    }
    let skip = 30 + u16le(&buf, 26) as usize + u16le(&buf, 28) as usize;
    if skip + entry.csize as usize > buf.len() {
        buf = read_at(file, entry.offset, skip + entry.csize as usize).map_err(|_| bad())?;
        if skip + entry.csize as usize > buf.len() {
            return Err(bad());
        }
    }
    let raw = &buf[skip..skip + entry.csize as usize];
    match entry.method {
        0 => Ok(raw.to_vec()),
        8 => {
            let mut out = Vec::with_capacity(entry.usize.min(512 << 20) as usize);
            flate2::read::DeflateDecoder::new(raw).read_to_end(&mut out).map_err(|_| bad())?;
            Ok(out)
        }
        _ => Err(BookError::new("bad-method")),
    }
}

/// Fichiers considérés comme des pages.
pub fn is_image(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    [".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".bmp"].iter().any(|e| n.ends_with(e))
}

/// Fichiers parasites : dossiers macOS, fichiers cachés (un composant du chemin commence par « . »).
pub fn is_junk(name: &str) -> bool {
    name.split('/').any(|part| part.starts_with('.') || part == "__MACOSX")
}

/// Tri « naturel » insensible à la casse : « page 2 » avant « page 10 ».
pub fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        if a[i].is_ascii_digit() && b[j].is_ascii_digit() {
            let si = i;
            while i < a.len() && a[i].is_ascii_digit() {
                i += 1;
            }
            let sj = j;
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            let na = trim_zeros(&a[si..i]);
            let nb = trim_zeros(&b[sj..j]);
            let ord = na.len().cmp(&nb.len()).then_with(|| na.cmp(nb));
            if ord != Ordering::Equal {
                return ord;
            }
        } else {
            let (x, y) = (a[i].to_ascii_lowercase(), b[j].to_ascii_lowercase());
            if x != y {
                return x.cmp(&y);
            }
            i += 1;
            j += 1;
        }
    }
    (a.len() - i).cmp(&(b.len() - j))
}

fn trim_zeros(d: &[u8]) -> &[u8] {
    let k = d.iter().position(|&c| c != b'0').unwrap_or(d.len());
    &d[k..]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn make_zip(entries: &[(&str, &[u8], bool)]) -> tempfile::NamedTempFile {
        let f = tempfile::NamedTempFile::new().unwrap();
        let mut z = zip::ZipWriter::new(f.reopen().unwrap());
        for (name, data, deflate) in entries {
            let o = zip::write::SimpleFileOptions::default().compression_method(if *deflate {
                zip::CompressionMethod::Deflated
            } else {
                zip::CompressionMethod::Stored
            });
            z.start_file(*name, o).unwrap();
            z.write_all(data).unwrap();
        }
        z.finish().unwrap();
        f
    }

    #[test]
    fn reads_stored_and_deflated_entries() {
        let big: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let f = make_zip(&[("a.txt", b"hello", false), ("dir/b.bin", &big, true)]);
        let file = File::open(f.path()).unwrap();
        let size = file.metadata().unwrap().len();
        let dir = read_directory(&file, size).unwrap();
        assert_eq!(dir.len(), 2);
        assert_eq!(dir[1].name, "dir/b.bin");
        assert_eq!(read_entry(&file, &dir[0]).unwrap(), b"hello");
        assert_eq!(read_entry(&file, &dir[1]).unwrap(), big);
    }

    #[test]
    fn rejects_non_zip() {
        let mut f = tempfile::NamedTempFile::new().unwrap();
        f.write_all(&[7u8; 1000]).unwrap();
        let file = File::open(f.path()).unwrap();
        assert_eq!(read_directory(&file, 1000).unwrap_err().code, "bad-archive");
    }

    #[test]
    fn natural_order() {
        let mut v = vec!["p10.jpg", "P2.jpg", "p1.jpg", "p02b.jpg", "a/p3.jpg"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, ["a/p3.jpg", "p1.jpg", "P2.jpg", "p02b.jpg", "p10.jpg"]);
    }

    #[test]
    fn junk_and_images() {
        assert!(is_junk("__MACOSX/._p1.jpg"));
        assert!(is_junk("ch1/.thumb.jpg"));
        assert!(!is_junk("ch1/p1.jpg"));
        assert!(is_image("X.JPEG") && is_image("a.webp") && !is_image("info.xml"));
    }
}
