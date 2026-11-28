//! Les livres : ouverture (PDF ou CBZ), proportions des pages, rendu d'une page prête pour la carte graphique.
//!
//! Toutes les sources ont la même forme, le reste de l'application ignore le format réel du livre.
//! Le gros du travail qui était fait en JavaScript (décodage des images, redimensionnement, composition
//! sur le fond « papier ») est fait ici, en Rust, hors du fil de l'interface. La page part ensuite vers
//! la carte graphique SANS repasser par un canvas : ce sont directement les pixels RGBA de la texture.

pub mod meta;
pub mod rar;
pub mod zip;
/// PDF : poppler sous Linux. Ailleurs (Windows, macOS), un module vide qui refuse les PDF proprement ;
/// il faudrait y brancher pdfium (pdfium-render) pour les prendre en charge.
#[cfg(target_os = "linux")]
pub mod pdf;
#[cfg(not(target_os = "linux"))]
pub mod pdf {
    use super::{BookError, Rgb};
    pub struct PdfDoc {
        pub pages: usize,
    }
    impl PdfDoc {
        pub fn open(_: &std::path::Path) -> Result<Self, BookError> {
            Err(BookError::new("bad-pdf"))
        }
        pub fn page_size(&self, _: usize) -> Option<(f64, f64)> {
            None
        }
        pub fn render(&self, _: usize, _: usize, _: usize) -> Result<Rgb, BookError> {
            Err(BookError::new("bad-pdf"))
        }
        pub fn meta(&self) -> super::meta::Meta {
            Default::default()
        }
    }
}

use std::fs::File;
use std::io::Cursor;
use std::path::{Path, PathBuf};

use fast_image_resize as fr;
use serde::Serialize;

/// Erreur au code court (« bad-pdf », « cbr »…), traduite en phrase claire par l'interface.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BookError {
    pub code: &'static str,
}
impl BookError {
    pub fn new(code: &'static str) -> Self {
        BookError { code }
    }
}
impl std::fmt::Display for BookError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code)
    }
}

/// Couleur du papier sur lequel la page est posée (#f6f3ea).
pub const PAPER: [u8; 3] = [246, 243, 234];
/// Taille maximale d'une texture de page acceptée depuis l'interface.
pub const MAX_TEX: usize = 4096;

pub enum Source {
    /// `comic` : le fichier ComicInfo.xml de l'archive, s'il y en a un.
    Cbz { file: File, entries: Vec<zip::Entry>, comic: Option<zip::Entry> },
    /// Archive RAR (CBR, ou CBZ qui est en fait un RAR) ; les noms des pages sont dans `RarSource::names`.
    Rar(rar::RarSource),
    Pdf(pdf::PdfDoc),
}

pub struct Book {
    pub source: Source,
    pub kind: &'static str,
    pub title: String,
    pub name: String,
    pub size: u64,
    pub path: PathBuf,
    pub pages: usize,
}

#[derive(Serialize, Clone, Debug)]
pub struct BookInfo {
    pub id: u32,
    pub kind: &'static str,
    pub title: String,
    pub name: String,
    pub size: u64,
    pub path: String,
    #[serde(rename = "pageCount")]
    pub page_count: usize,
    pub aspect: f64,
}

/// Pixels RGB d'une image (3 octets par pixel, lignes contiguës).
pub struct Rgb {
    pub w: usize,
    pub h: usize,
    pub data: Vec<u8>,
}

pub fn title_of(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    for ext in [".pdf", ".cbz", ".zip", ".cbr", ".rar"] {
        if lower.ends_with(ext) {
            return name[..name.len() - ext.len()].to_string();
        }
    }
    name.to_string()
}

impl Book {
    /// Ouvre un livre. Le format est reconnu par les premiers octets (« %PDF », « PK »), puis par l'extension.
    pub fn open(path: &Path) -> Result<Book, BookError> {
        let file = File::open(path).map_err(|_| BookError::new("missing"))?;
        let size = file.metadata().map_err(|_| BookError::new("missing"))?.len();
        let head = zip::read_at(&file, 0, 5).unwrap_or_default();
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let lower = name.to_ascii_lowercase();
        let title = title_of(&name);
        let book = |source, kind, pages| Book { source, kind, title: title.clone(), name: name.clone(), size, path: path.to_path_buf(), pages };
        // Les premiers octets d'abord : un « .cbz » est parfois un RAR renommé, et inversement.
        let (is_pdf, is_zip, is_rar) = (head.starts_with(b"%PDF"), head.starts_with(b"PK"), head.starts_with(b"Rar!"));
        let magic = is_pdf || is_zip || is_rar;
        if is_pdf || (!magic && lower.ends_with(".pdf")) {
            drop(file);
            let doc = pdf::PdfDoc::open(path)?;
            let pages = doc.pages;
            return Ok(book(Source::Pdf(doc), "pdf", pages));
        }
        if is_zip || (!magic && (lower.ends_with(".cbz") || lower.ends_with(".zip"))) {
            let all = zip::read_directory(&file, size)?;
            let comic = all
                .iter()
                .find(|e| !zip::is_junk(&e.name) && !e.encrypted && e.name.rsplit('/').next().is_some_and(|n| n.eq_ignore_ascii_case("comicinfo.xml")))
                .cloned();
            let mut entries: Vec<_> = all.into_iter().filter(|e| zip::is_image(&e.name) && !zip::is_junk(&e.name) && !e.encrypted).collect();
            entries.sort_by(|a, b| zip::natural_cmp(&a.name, &b.name));
            if entries.is_empty() {
                return Err(BookError::new("no-images"));
            }
            let pages = entries.len();
            return Ok(book(Source::Cbz { file, entries, comic }, "cbz", pages));
        }
        if is_rar || (!magic && (lower.ends_with(".cbr") || lower.ends_with(".rar"))) {
            drop(file);
            let mut src = rar::RarSource::open(path, |n| zip::is_image(n) && !zip::is_junk(n))?;
            src.names.sort_by(|a, b| zip::natural_cmp(a, b));
            if src.names.is_empty() {
                return Err(BookError::new("no-images"));
            }
            let pages = src.names.len();
            return Ok(book(Source::Rar(src), "cbz", pages));
        }
        Err(BookError::new("unsupported"))
    }

    pub fn info(&self, id: u32) -> BookInfo {
        BookInfo {
            id,
            kind: self.kind,
            title: self.title.clone(),
            name: self.name.clone(),
            size: self.size,
            path: self.path.to_string_lossy().into_owned(),
            page_count: self.pages,
            aspect: self.aspect(),
        }
    }

    /// Proportion largeur/hauteur des pages, mesurée sur quelques pages (la couverture en dernier recours).
    /// Pour un CBZ, seul l'en-tête de chaque image est lu : rien n'est décodé.
    pub fn aspect(&self) -> f64 {
        let mut out = Vec::new();
        match &self.source {
            Source::Cbz { file, entries, .. } => {
                for i in [1usize, 2, 3, 4, 0].into_iter().filter(|&i| i < entries.len()).take(4) {
                    if let Ok(bytes) = zip::read_entry(file, &entries[i]) {
                        if let Ok((w, h)) = image::ImageReader::new(Cursor::new(&bytes)).with_guessed_format().map_err(|_| ()).and_then(|r| r.into_dimensions().map_err(|_| ())) {
                            if h > 0 {
                                out.push(w as f64 / h as f64);
                            }
                        }
                    }
                }
            }
            Source::Rar(src) => {
                for i in [1usize, 2, 3, 4, 0].into_iter().filter(|&i| i < src.names.len()).take(4) {
                    if let Ok(bytes) = src.read(&src.names[i]) {
                        if let Ok((w, h)) = image::ImageReader::new(Cursor::new(&bytes[..])).with_guessed_format().map_err(|_| ()).and_then(|r| r.into_dimensions().map_err(|_| ())) {
                            if h > 0 {
                                out.push(w as f64 / h as f64);
                            }
                        }
                    }
                }
            }
            Source::Pdf(doc) => {
                for i in [1usize, 2, 3, 4, 0].into_iter().filter(|&i| i < doc.pages).take(4) {
                    if let Some((w, h)) = doc.page_size(i) {
                        out.push(w / h);
                    }
                }
            }
        }
        pick_aspect(&out)
    }

    /// L'image de la page i, à sa taille d'origine (CBZ) ou dessinée pour tenir dans max_w × max_h (PDF).
    pub fn page_rgb(&self, i: usize, max_w: usize, max_h: usize) -> Result<Rgb, BookError> {
        if i >= self.pages {
            return Err(BookError::new("bad-page"));
        }
        match &self.source {
            Source::Cbz { file, entries, .. } => decode(&zip::read_entry(file, &entries[i])?),
            Source::Rar(src) => decode(&src.read(&src.names[i])?),
            Source::Pdf(doc) => doc.render(i, max_w, max_h),
        }
    }

    /// La page i centrée sur un fond papier de box_w × box_h pixels, prête à devenir une texture :
    /// 8 octets d'en-tête (largeur, hauteur) puis les pixels RGBA, lignes de BAS en HAUT (convention WebGL).
    pub fn render_texture(&self, i: usize, box_w: usize, box_h: usize) -> Result<Vec<u8>, BookError> {
        let (bw, bh) = (box_w.clamp(1, MAX_TEX), box_h.clamp(1, MAX_TEX));
        let img = self.page_rgb(i, bw, bh)?;
        Ok(fit_texture(&img, bw, bh))
    }

    /// Série, résumé, genres, chapitres… (voir meta.rs). Ne lit que de petits fichiers ou l'en-tête du PDF.
    pub fn meta(&self) -> meta::Meta {
        match &self.source {
            Source::Cbz { file, entries, comic } => {
                let mut m = comic.as_ref().and_then(|e| zip::read_entry(file, e).ok()).map(|b| meta::from_comicinfo(&b)).unwrap_or_default();
                let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
                (m.chapters, m.chapter_names) = meta::chapters_from_folders(&names);
                m
            }
            Source::Rar(src) => {
                let mut m = src.comic.as_ref().and_then(|n| src.read(n).ok()).map(|b| meta::from_comicinfo(&b)).unwrap_or_default();
                let names: Vec<&str> = src.names.iter().map(|n| n.as_str()).collect();
                (m.chapters, m.chapter_names) = meta::chapters_from_folders(&names);
                m
            }
            Source::Pdf(doc) => doc.meta(),
        }
    }

    /// Miniature de couverture (JPEG, `height` pixels de haut) pour la bibliothèque.
    pub fn cover_jpeg(&self, height: usize) -> Result<Vec<u8>, BookError> {
        let img = self.page_rgb(0, height * 8, height)?;
        let s = height as f64 / img.h as f64;
        let w = ((img.w as f64 * s).round() as usize).max(1);
        let small = resize(&img, w, height)?;
        let mut out = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 82)
            .encode(&small.data, small.w as u32, small.h as u32, image::ExtendedColorType::Rgb8)
            .map_err(|_| BookError::new("cover"))?;
        Ok(out)
    }
}

/// Choisit la proportion des pages à partir de quelques pages témoins, en ignorant les doubles pages.
pub fn pick_aspect(samples: &[f64]) -> f64 {
    let upright: Vec<f64> = samples.iter().copied().filter(|&a| a < 1.05).collect();
    let mut s = if upright.is_empty() { samples.to_vec() } else { upright };
    if s.is_empty() {
        return 0.7;
    }
    s.sort_by(|a, b| a.total_cmp(b));
    s[s.len() / 2].clamp(0.5, 1.0)
}

/// Décode une image (JPEG, PNG, WebP, GIF, BMP) en RGB ; la transparence est posée sur le papier.
pub fn decode(bytes: &[u8]) -> Result<Rgb, BookError> {
    let img = image::load_from_memory(bytes).map_err(|_| BookError::new("bad-image"))?;
    let (w, h) = (img.width() as usize, img.height() as usize);
    if img.color().has_alpha() {
        let rgba = img.into_rgba8();
        let mut data = Vec::with_capacity(w * h * 3);
        for px in rgba.as_raw().chunks_exact(4) {
            let a = px[3] as u32;
            for c in 0..3 {
                data.push(((px[c] as u32 * a + PAPER[c] as u32 * (255 - a) + 127) / 255) as u8);
            }
        }
        Ok(Rgb { w, h, data })
    } else {
        Ok(Rgb { w, h, data: img.into_rgb8().into_raw() })
    }
}

/// Redimensionnement (SIMD, filtre Catmull-Rom : net et sans halo).
pub fn resize(img: &Rgb, w: usize, h: usize) -> Result<Rgb, BookError> {
    if img.w == w && img.h == h {
        return Ok(Rgb { w, h, data: img.data.clone() });
    }
    let err = |_| BookError::new("resize");
    let src = fr::images::ImageRef::new(img.w as u32, img.h as u32, &img.data, fr::PixelType::U8x3).map_err(|_| BookError::new("resize"))?;
    let mut dst = fr::images::Image::new(w as u32, h as u32, fr::PixelType::U8x3);
    fr::Resizer::new()
        .resize(&src, &mut dst, &fr::ResizeOptions::new().resize_alg(fr::ResizeAlg::Convolution(fr::FilterType::CatmullRom)))
        .map_err(err)?;
    Ok(Rgb { w, h, data: dst.into_vec() })
}

/// Centre l'image sur un fond papier de bw × bh (en conservant ses proportions) et produit la texture.
pub fn fit_texture(img: &Rgb, bw: usize, bh: usize) -> Vec<u8> {
    let s = (bw as f64 / img.w as f64).min(bh as f64 / img.h as f64);
    let dw = ((img.w as f64 * s).round() as usize).clamp(1, bw);
    let dh = ((img.h as f64 * s).round() as usize).clamp(1, bh);
    let scaled;
    let img = if (dw, dh) == (img.w, img.h) {
        img
    } else {
        scaled = resize(img, dw, dh).unwrap_or_else(|_| Rgb { w: img.w, h: img.h, data: img.data.clone() });
        &scaled
    };
    let (dw, dh) = (img.w.min(bw), img.h.min(bh));
    let (x0, y0) = ((bw - dw) / 2, (bh - dh) / 2);
    let mut out = vec![0u8; 8 + bw * bh * 4];
    out[0..4].copy_from_slice(&(bw as u32).to_le_bytes());
    out[4..8].copy_from_slice(&(bh as u32).to_le_bytes());
    let px = &mut out[8..];
    let paper = u32::from_le_bytes([PAPER[0], PAPER[1], PAPER[2], 255]).to_le_bytes();
    for chunk in px.chunks_exact_mut(4) {
        chunk.copy_from_slice(&paper);
    }
    for y in 0..dh {
        // Ligne y de l'image (de haut en bas) → ligne (bh - 1 - (y0 + y)) de la texture (de bas en haut).
        let row = bh - 1 - (y0 + y);
        let dst = &mut px[(row * bw + x0) * 4..(row * bw + x0 + dw) * 4];
        let src = &img.data[y * img.w * 3..y * img.w * 3 + dw * 3];
        for (d, s) in dst.chunks_exact_mut(4).zip(src.chunks_exact(3)) {
            d[0] = s[0];
            d[1] = s[1];
            d[2] = s[2];
            d[3] = 255;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn jpeg(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(w, h, image::Rgb(rgb));
        let mut out = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 95).encode_image(&img).unwrap();
        out
    }

    fn cbz(pages: &[(&str, Vec<u8>)]) -> tempfile::NamedTempFile {
        let f = tempfile::Builder::new().suffix(".cbz").tempfile().unwrap();
        let mut z = ::zip::ZipWriter::new(f.reopen().unwrap());
        for (n, d) in pages {
            z.start_file(*n, ::zip::write::SimpleFileOptions::default().compression_method(::zip::CompressionMethod::Stored)).unwrap();
            z.write_all(d).unwrap();
        }
        z.finish().unwrap();
        f
    }

    #[test]
    fn opens_cbz_in_natural_order_and_skips_junk() {
        let f = cbz(&[
            ("p10.jpg", jpeg(70, 100, [0, 0, 255])),
            ("p2.jpg", jpeg(70, 100, [255, 0, 0])),
            ("__MACOSX/._p1.jpg", vec![1, 2, 3]),
            ("info.txt", b"x".to_vec()),
            ("p1.jpg", jpeg(70, 100, [0, 255, 0])),
        ]);
        let b = Book::open(f.path()).unwrap();
        assert_eq!(b.kind, "cbz");
        assert_eq!(b.pages, 3);
        assert!((b.aspect() - 0.7).abs() < 0.01);
        let first = b.page_rgb(0, 0, 0).unwrap();
        assert!(first.data[1] > 200 && first.data[0] < 40, "page 1 is the green one");
    }

    #[test]
    fn texture_is_boxed_centred_and_flipped() {
        // Image 2×4 : moitié haute rouge, moitié basse bleue, posée dans une boîte 4×4.
        let mut data = Vec::new();
        for y in 0..4 {
            for _ in 0..2 {
                data.extend_from_slice(if y < 2 { &[255, 0, 0] } else { &[0, 0, 255] });
            }
        }
        let t = fit_texture(&Rgb { w: 2, h: 4, data }, 4, 4);
        assert_eq!(u32::from_le_bytes(t[0..4].try_into().unwrap()), 4);
        let px = |x: usize, y: usize| &t[8 + (y * 4 + x) * 4..8 + (y * 4 + x) * 4 + 4];
        assert_eq!(px(0, 0), &[246, 243, 234, 255], "left margin is paper");
        assert_eq!(px(1, 0), &[0, 0, 255, 255], "first texture row is the BOTTOM of the page");
        assert_eq!(px(1, 3), &[255, 0, 0, 255]);
    }

    #[test]
    fn texture_downscales_large_pages() {
        let img = decode(&jpeg(1400, 2000, [10, 20, 30])).unwrap();
        let t = fit_texture(&img, 700, 1000);
        assert_eq!(t.len(), 8 + 700 * 1000 * 4);
        let mid = 8 + (500 * 700 + 350) * 4;
        assert!((t[mid] as i32 - 10).abs() < 6 && (t[mid + 2] as i32 - 30).abs() < 6);
    }

    #[test]
    fn transparent_png_sits_on_paper() {
        let img = image::RgbaImage::from_pixel(2, 2, image::Rgba([0, 0, 0, 0]));
        let mut out = Vec::new();
        img.write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png).unwrap();
        assert_eq!(&decode(&out).unwrap().data[0..3], &PAPER);
    }

    #[test]
    fn aspect_ignores_double_pages() {
        assert!((pick_aspect(&[0.7, 1.4, 0.69, 1.4]) - 0.7).abs() < 1e-9);
        assert_eq!(pick_aspect(&[]), 0.7);
        assert_eq!(pick_aspect(&[0.2]), 0.5);
    }

    #[test]
    fn detects_formats() {
        let mut f = tempfile::Builder::new().suffix(".cbr").tempfile().unwrap();
        f.write_all(b"Rar!\x1a\x07").unwrap();
        assert!(["bad-rar", "no-images"].contains(&Book::open(f.path()).err().unwrap().code));
        // Un « .cbz » qui est en réalité un RAR est reconnu à ses premiers octets, pas à son nom.
        let mut f = tempfile::Builder::new().suffix(".cbz").tempfile().unwrap();
        f.write_all(b"Rar!\x1a\x07\x01\x00").unwrap();
        assert!(["bad-rar", "no-images"].contains(&Book::open(f.path()).err().unwrap().code), "read as RAR, not as ZIP");
        let mut f = tempfile::Builder::new().suffix(".txt").tempfile().unwrap();
        f.write_all(b"hello").unwrap();
        assert_eq!(Book::open(f.path()).err().unwrap().code, "unsupported");
        let f = cbz(&[("readme.txt", b"no pages".to_vec())]);
        assert_eq!(Book::open(f.path()).err().unwrap().code, "no-images");
    }

    #[test]
    fn cover_is_a_small_jpeg() {
        let f = cbz(&[("1.jpg", jpeg(1400, 2000, [200, 30, 30]))]);
        let b = Book::open(f.path()).unwrap();
        let c = b.cover_jpeg(300).unwrap();
        let d = image::load_from_memory(&c).unwrap();
        assert_eq!((d.width(), d.height()), (210, 300));
    }

    #[test]
    fn titles() {
        assert_eq!(title_of("Berserk T01.CBZ"), "Berserk T01");
        assert_eq!(title_of("a.pdf"), "a");
    }
}
