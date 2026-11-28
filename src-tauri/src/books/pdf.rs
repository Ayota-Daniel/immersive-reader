//! Rendu des PDF par poppler (la bibliothèque native qu'utilisent les lecteurs PDF de Linux),
//! à la place de pdf.js. Poppler lit le fichier à la demande : seul ce qui sert à la page est chargé.
//!
//! Liaison minimale écrite à la main (une dizaine de fonctions C de poppler-glib et de cairo) :
//! aucune dépendance supplémentaire, et pas de conflit avec les versions de glib utilisées par Tauri.

use std::ffi::{c_char, c_double, c_int, c_void, CStr, CString};
use std::path::Path;
use std::sync::Mutex;

use super::meta::Meta;
use super::{BookError, Rgb};

/// Les entrées d'un niveau de la table des matières : (page à partir de 0, titre).
unsafe fn outline_level(doc: *mut c_void, iter: *mut c_void) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    loop {
        let action = poppler_index_iter_get_action(iter);
        if !action.is_null() {
            let a = &*action;
            if a.kind == POPPLER_ACTION_GOTO_DEST && !a.dest.is_null() {
                let mut page = (*a.dest).page_num;
                if (*a.dest).kind == POPPLER_DEST_NAMED && !(*a.dest).named_dest.is_null() {
                    let found = poppler_document_find_dest(doc, (*a.dest).named_dest);
                    page = if found.is_null() { 0 } else { (*found).page_num };
                    if !found.is_null() {
                        poppler_dest_free(found);
                    }
                }
                let title = if a.title.is_null() { String::new() } else { CStr::from_ptr(a.title).to_string_lossy().trim().to_string() };
                if page >= 1 {
                    out.push(((page - 1) as u32, title));
                }
            }
            poppler_action_free(action);
        }
        if poppler_index_iter_next(iter) == 0 || out.len() > 400 {
            break;
        }
    }
    out
}

#[repr(C)]
struct GError {
    domain: u32,
    code: c_int,
    message: *const c_char,
}

#[link(name = "poppler-glib")]
extern "C" {
    fn poppler_document_new_from_file(uri: *const c_char, password: *const c_char, error: *mut *mut GError) -> *mut c_void;
    fn poppler_document_get_n_pages(doc: *mut c_void) -> c_int;
    fn poppler_document_get_page(doc: *mut c_void, index: c_int) -> *mut c_void;
    fn poppler_page_get_size(page: *mut c_void, w: *mut c_double, h: *mut c_double);
    fn poppler_page_render(page: *mut c_void, cairo: *mut c_void);
    fn poppler_document_get_title(doc: *mut c_void) -> *mut c_char;
    fn poppler_document_get_author(doc: *mut c_void) -> *mut c_char;
    fn poppler_document_get_subject(doc: *mut c_void) -> *mut c_char;
    fn poppler_document_get_keywords(doc: *mut c_void) -> *mut c_char;
    fn poppler_index_iter_new(doc: *mut c_void) -> *mut c_void;
    fn poppler_index_iter_get_child(iter: *mut c_void) -> *mut c_void;
    fn poppler_index_iter_get_action(iter: *mut c_void) -> *mut PopplerActionGotoDest;
    fn poppler_index_iter_next(iter: *mut c_void) -> c_int;
    fn poppler_index_iter_free(iter: *mut c_void);
    fn poppler_action_free(action: *mut PopplerActionGotoDest);
    fn poppler_document_find_dest(doc: *mut c_void, name: *const c_char) -> *mut PopplerDest;
    fn poppler_dest_free(dest: *mut PopplerDest);
}

/// Début commun de toutes les actions poppler (PopplerActionAny / PopplerActionGotoDest).
#[repr(C)]
struct PopplerActionGotoDest {
    kind: c_int,
    title: *const c_char,
    dest: *mut PopplerDest,
}
#[repr(C)]
struct PopplerDest {
    kind: c_int,
    page_num: c_int,
    left: c_double,
    bottom: c_double,
    right: c_double,
    top: c_double,
    zoom: c_double,
    named_dest: *const c_char,
}
const POPPLER_ACTION_GOTO_DEST: c_int = 2;
const POPPLER_DEST_NAMED: c_int = 9;
#[link(name = "glib-2.0")]
extern "C" {
    fn g_filename_to_uri(filename: *const c_char, hostname: *const c_char, error: *mut *mut GError) -> *mut c_char;
    fn g_free(p: *mut c_void);
    fn g_error_free(e: *mut GError);
}
#[link(name = "gobject-2.0")]
extern "C" {
    fn g_object_unref(p: *mut c_void);
}
#[link(name = "cairo")]
extern "C" {
    fn cairo_image_surface_create(format: c_int, w: c_int, h: c_int) -> *mut c_void;
    fn cairo_surface_status(s: *mut c_void) -> c_int;
    fn cairo_create(s: *mut c_void) -> *mut c_void;
    fn cairo_scale(cr: *mut c_void, sx: c_double, sy: c_double);
    fn cairo_set_source_rgb(cr: *mut c_void, r: c_double, g: c_double, b: c_double);
    fn cairo_paint(cr: *mut c_void);
    fn cairo_destroy(cr: *mut c_void);
    fn cairo_surface_flush(s: *mut c_void);
    fn cairo_image_surface_get_data(s: *mut c_void) -> *mut u8;
    fn cairo_image_surface_get_stride(s: *mut c_void) -> c_int;
    fn cairo_surface_destroy(s: *mut c_void);
}
const CAIRO_FORMAT_RGB24: c_int = 1;
/// POPPLER_ERROR_ENCRYPTED
const POPPLER_ERROR_ENCRYPTED: c_int = 1;

struct Doc(*mut c_void);
// SAFETY : le document n'est utilisé que sous le verrou de `PdfDoc` (poppler n'est pas sûr
// pour plusieurs fils sur un même document, mais l'est pour des documents distincts).
unsafe impl Send for Doc {}
impl Drop for Doc {
    fn drop(&mut self) {
        unsafe { g_object_unref(self.0) }
    }
}

pub struct PdfDoc {
    doc: Mutex<Doc>,
    pub pages: usize,
}

impl PdfDoc {
    pub fn open(path: &Path) -> Result<Self, BookError> {
        let bad = || BookError::new("bad-pdf");
        let cpath = CString::new(path.to_string_lossy().as_bytes()).map_err(|_| bad())?;
        unsafe {
            let mut err: *mut GError = std::ptr::null_mut();
            let uri = g_filename_to_uri(cpath.as_ptr(), std::ptr::null(), &mut err);
            if uri.is_null() {
                if !err.is_null() {
                    g_error_free(err);
                }
                return Err(bad());
            }
            let doc = poppler_document_new_from_file(uri, std::ptr::null(), &mut err);
            g_free(uri as *mut c_void);
            if doc.is_null() {
                let code = if err.is_null() { -1 } else { (*err).code };
                if !err.is_null() {
                    let _msg = CStr::from_ptr((*err).message).to_string_lossy();
                    g_error_free(err);
                }
                return Err(BookError::new(if code == POPPLER_ERROR_ENCRYPTED { "pdf-password" } else { "bad-pdf" }));
            }
            let pages = poppler_document_get_n_pages(doc).max(0) as usize;
            let d = PdfDoc { doc: Mutex::new(Doc(doc)), pages };
            if pages == 0 {
                return Err(bad());
            }
            Ok(d)
        }
    }

    /// Propriétés du document et table des matières (premier niveau utile) comme chapitres.
    pub fn meta(&self) -> Meta {
        let Ok(d) = self.doc.lock() else { return Meta::default() };
        let doc = d.0;
        unsafe {
            let text = |p: *mut c_char| -> String {
                if p.is_null() {
                    return String::new();
                }
                let s = CStr::from_ptr(p).to_string_lossy().trim().to_string();
                g_free(p as *mut c_void);
                s
            };
            let mut m = Meta { title: text(poppler_document_get_title(doc)), writer: text(poppler_document_get_author(doc)), summary: text(poppler_document_get_subject(doc)), ..Default::default() };
            m.genres = text(poppler_document_get_keywords(doc)).split([',', ';']).map(|k| k.trim().to_string()).filter(|k| !k.is_empty() && k.len() < 40 && !k.eq_ignore_ascii_case(&m.title)).take(6).collect();
            let root = poppler_index_iter_new(doc);
            if !root.is_null() {
                let mut items = outline_level(doc, root);
                // Une table qui ne contient qu'une entrée (le titre du livre) : on descend d'un niveau.
                if items.len() <= 1 {
                    let child = poppler_index_iter_get_child(root);
                    if !child.is_null() {
                        items = outline_level(doc, child);
                        poppler_index_iter_free(child);
                    }
                }
                poppler_index_iter_free(root);
                items.sort_by_key(|i| i.0);
                items.dedup_by_key(|i| i.0);
                if items.len() >= 2 {
                    (m.chapters, m.chapter_names) = items.into_iter().map(|(p, n)| (p, n.chars().take(80).collect())).unzip();
                }
            }
            m
        }
    }

    /// Taille de la page i en points.
    pub fn page_size(&self, i: usize) -> Option<(f64, f64)> {
        let d = self.doc.lock().ok()?;
        unsafe {
            let page = poppler_document_get_page(d.0, i as c_int);
            if page.is_null() {
                return None;
            }
            let (mut w, mut h) = (0.0, 0.0);
            poppler_page_get_size(page, &mut w, &mut h);
            g_object_unref(page);
            (w > 0.0 && h > 0.0).then_some((w, h))
        }
    }

    /// Dessine la page i sur fond blanc, pour qu'elle tienne dans max_w × max_h pixels.
    pub fn render(&self, i: usize, max_w: usize, max_h: usize) -> Result<Rgb, BookError> {
        let bad = || BookError::new("bad-pdf");
        let d = self.doc.lock().map_err(|_| bad())?;
        unsafe {
            let page = poppler_document_get_page(d.0, i as c_int);
            if page.is_null() {
                return Err(bad());
            }
            let (mut pw, mut ph) = (0.0, 0.0);
            poppler_page_get_size(page, &mut pw, &mut ph);
            if pw <= 0.0 || ph <= 0.0 {
                g_object_unref(page);
                return Err(bad());
            }
            let scale = (max_w as f64 / pw).min(max_h as f64 / ph);
            let w = ((pw * scale).round() as usize).max(1);
            let h = ((ph * scale).round() as usize).max(1);
            let surface = cairo_image_surface_create(CAIRO_FORMAT_RGB24, w as c_int, h as c_int);
            if cairo_surface_status(surface) != 0 {
                cairo_surface_destroy(surface);
                g_object_unref(page);
                return Err(bad());
            }
            let cr = cairo_create(surface);
            cairo_set_source_rgb(cr, 1.0, 1.0, 1.0);
            cairo_paint(cr);
            cairo_scale(cr, scale, scale);
            poppler_page_render(page, cr);
            cairo_destroy(cr);
            g_object_unref(page);
            drop(d); // la conversion des pixels n'a plus besoin du document
            cairo_surface_flush(surface);
            let stride = cairo_image_surface_get_stride(surface) as usize;
            let src = std::slice::from_raw_parts(cairo_image_surface_get_data(surface), stride * h);
            // RGB24 de cairo = un mot de 32 bits 0x00RRGGBB, soit B, G, R, x en mémoire (petit-boutiste).
            let mut data = vec![0u8; w * h * 3];
            for y in 0..h {
                let row = &src[y * stride..y * stride + w * 4];
                let out = &mut data[y * w * 3..(y + 1) * w * 3];
                for (o, px) in out.chunks_exact_mut(3).zip(row.chunks_exact(4)) {
                    o[0] = px[2];
                    o[1] = px[1];
                    o[2] = px[0];
                }
            }
            cairo_surface_destroy(surface);
            Ok(Rgb { w, h, data })
        }
    }
}
