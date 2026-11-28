//! Essai sur de vrais livres, avec mesure des temps :
//!   IMMERSIVE_TEST_BOOKS="/chemin/tome.cbz:/chemin/doc.pdf" cargo test --release -p immersive-reader --test real_books -- --nocapture
//! Sans la variable, le test ne fait rien.

use std::path::Path;
use std::time::Instant;

use immersive_reader_lib::books::Book;

#[test]
fn render_real_books() {
    let Ok(list) = std::env::var("IMMERSIVE_TEST_BOOKS") else {
        eprintln!("IMMERSIVE_TEST_BOOKS not set: skipped");
        return;
    };
    for path in list.split(':').filter(|p| !p.is_empty()) {
        let t = Instant::now();
        let book = Book::open(Path::new(path)).unwrap_or_else(|e| panic!("{path}: {e}"));
        let open_ms = t.elapsed().as_secs_f64() * 1e3;
        let t = Instant::now();
        let aspect = book.aspect();
        let aspect_ms = t.elapsed().as_secs_f64() * 1e3;
        let h = 1728usize;
        let w = (h as f64 * aspect).round() as usize;
        let n = book.pages.min(12);
        let t = Instant::now();
        for i in 0..n {
            let tex = book.render_texture(i, w, h).unwrap_or_else(|e| panic!("{path} page {i}: {e}"));
            assert_eq!(tex.len(), 8 + w * h * 4);
        }
        let page_ms = t.elapsed().as_secs_f64() * 1e3 / n as f64;
        let t = Instant::now();
        let cover = book.cover_jpeg(300).unwrap();
        let cover_ms = t.elapsed().as_secs_f64() * 1e3;
        eprintln!(
            "{} [{}] {} pages, aspect {:.3} | open {:.1} ms, aspect {:.1} ms, page {}x{} {:.1} ms/page, cover {:.1} ms ({} KB)",
            book.name, book.kind, book.pages, aspect, open_ms, aspect_ms, w, h, page_ms, cover_ms, cover.len() / 1024
        );
        let t = Instant::now();
        let m = book.meta();
        eprintln!(
            "  meta {:.1} ms: title {:?}, writer {:?}, genres {:?}, {} chapters {:?}",
            t.elapsed().as_secs_f64() * 1e3, m.title, m.writer, m.genres, m.chapters.len(),
            m.chapters.iter().zip(&m.chapter_names).take(4).collect::<Vec<_>>()
        );
    }
}
