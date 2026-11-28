//! Ce qu'on sait d'un livre au-delà de ses images : série, tome, résumé, genres, auteur, sens de
//! lecture, et découpage en chapitres.
//!
//! Sources :
//!   • CBZ : le fichier `ComicInfo.xml` (format répandu, écrit par la plupart des gestionnaires de
//!     mangas et de BD) ; les chapitres sont déduits des dossiers de l'archive (« Ch. 12/001.jpg »).
//!   • PDF : les propriétés du document (titre, auteur, sujet, mots-clés) et sa table des matières.
//!
//! Tout est facultatif : un livre sans rien de tout cela a une fiche vide, et l'interface se contente
//! du nom du fichier et du nombre de pages.

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Meta {
    pub series: String,
    pub number: String,
    pub title: String,
    pub summary: String,
    pub genres: Vec<String>,
    pub writer: String,
    pub year: u32,
    /// Sens de lecture indiqué par le fichier (Some(true) : manga, de droite à gauche).
    pub rtl: Option<bool>,
    /// Première page (à partir de 0) de chaque chapitre ; vide si le livre n'est pas découpé.
    pub chapters: Vec<u32>,
    /// Nom de chaque chapitre (même longueur que `chapters`).
    #[serde(rename = "chapterNames")]
    pub chapter_names: Vec<String>,
}

/// Contenu d'une balise XML simple (`<Tag>texte</Tag>`), entités décodées. Suffisant pour ComicInfo,
/// dont toutes les valeurs sont du texte sans sous-balise.
fn tag(xml: &str, name: &str) -> Option<String> {
    let open = format!("<{name}>");
    let close = format!("</{name}>");
    let a = xml.find(&open)? + open.len();
    let b = a + xml[a..].find(&close)?;
    let raw = xml[a..b].trim();
    let raw = raw.strip_prefix("<![CDATA[").and_then(|s| s.strip_suffix("]]>")).unwrap_or(raw);
    let text = unescape(raw).trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let Some(end) = rest.find(';').filter(|&e| e <= 10) else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let ent = &rest[1..end];
        let ch = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ if ent.starts_with("#x") || ent.starts_with("#X") => u32::from_str_radix(&ent[2..], 16).ok().and_then(char::from_u32),
            _ if ent.starts_with('#') => ent[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Lit un ComicInfo.xml.
pub fn from_comicinfo(bytes: &[u8]) -> Meta {
    let xml = String::from_utf8_lossy(bytes);
    let xml = xml.as_ref();
    let mut genres: Vec<String> = Vec::new();
    for g in [tag(xml, "Genre"), tag(xml, "Tags")].into_iter().flatten() {
        for part in g.split([',', ';']) {
            let p = part.trim();
            if !p.is_empty() && !genres.iter().any(|x| x.eq_ignore_ascii_case(p)) {
                genres.push(p.to_string());
            }
        }
    }
    genres.truncate(6);
    let number = tag(xml, "Number").or_else(|| tag(xml, "Volume")).unwrap_or_default();
    Meta {
        series: tag(xml, "Series").unwrap_or_default(),
        number,
        title: tag(xml, "Title").unwrap_or_default(),
        summary: tag(xml, "Summary").unwrap_or_default(),
        genres,
        writer: tag(xml, "Writer").unwrap_or_default(),
        year: tag(xml, "Year").and_then(|y| y.parse().ok()).filter(|&y| y > 1000 && y < 3000).unwrap_or(0),
        rtl: tag(xml, "Manga").map(|m| m.eq_ignore_ascii_case("YesAndRightToLeft")),
        ..Default::default()
    }
}

/// Chapitres d'un CBZ : une suite d'images rangées dans des dossiers différents (« Ch. 01/…, Ch. 02/… »).
/// `names` : chemins des pages, dans l'ordre de lecture.
pub fn chapters_from_folders(names: &[&str]) -> (Vec<u32>, Vec<String>) {
    let dir = |n: &str| n.rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default();
    let mut starts = Vec::new();
    let mut labels = Vec::new();
    let mut prev: Option<String> = None;
    for (i, n) in names.iter().enumerate() {
        let d = dir(n);
        if prev.as_deref() != Some(d.as_str()) {
            starts.push(i as u32);
            labels.push(d.rsplit('/').next().unwrap_or("").trim().to_string());
            prev = Some(d);
        }
    }
    // Un seul dossier, ou presque une page par dossier : ce ne sont pas des chapitres.
    if starts.len() < 2 || starts.len() * 2 > names.len() {
        return (Vec::new(), Vec::new());
    }
    (starts, labels)
}

/// Chapitre (à partir de 0) qui contient la page `page`, s'il y a des chapitres.
pub fn chapter_of(chapters: &[u32], page: u32) -> Option<usize> {
    if chapters.is_empty() {
        return None;
    }
    Some(chapters.partition_point(|&s| s <= page).saturating_sub(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_comicinfo() {
        let xml = br#"<?xml version="1.0"?><ComicInfo><Title>Le Guerrier noir</Title><Series>Berserk</Series>
            <Number>3</Number><Summary>Guts &amp; Griffith &#233;voquent l&apos;avenir.</Summary>
            <Genre>Dark Fantasy, Action</Genre><Tags>action; Seinen</Tags><Writer>Kentaro Miura</Writer>
            <Year>1990</Year><Manga>YesAndRightToLeft</Manga></ComicInfo>"#;
        let m = from_comicinfo(xml);
        assert_eq!(m.series, "Berserk");
        assert_eq!(m.number, "3");
        assert_eq!(m.summary, "Guts & Griffith évoquent l'avenir.");
        assert_eq!(m.genres, ["Dark Fantasy", "Action", "Seinen"]);
        assert_eq!(m.year, 1990);
        assert_eq!(m.rtl, Some(true));
        assert_eq!(from_comicinfo(b"<ComicInfo><Manga>No</Manga></ComicInfo>").rtl, Some(false));
        assert_eq!(from_comicinfo(b"garbage").rtl, None);
    }

    #[test]
    fn chapters_from_archive_folders() {
        let names = ["v01/c001/01.jpg", "v01/c001/02.jpg", "v01/c001/03.jpg", "v01/c002/01.jpg", "v01/c002/02.jpg", "v01/c003/01.jpg"];
        let (s, l) = chapters_from_folders(&names);
        assert_eq!(s, [0, 3, 5]);
        assert_eq!(l, ["c001", "c002", "c003"]);
        assert_eq!(chapter_of(&s, 0), Some(0));
        assert_eq!(chapter_of(&s, 4), Some(1));
        assert_eq!(chapter_of(&s, 9), Some(2));
        assert!(chapters_from_folders(&["a.jpg", "b.jpg", "c.jpg"]).0.is_empty());
        assert!(chapters_from_folders(&["1/a.jpg", "2/b.jpg", "3/c.jpg"]).0.is_empty());
    }
}
