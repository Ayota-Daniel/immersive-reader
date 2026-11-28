//! Immersive Reader — la physique du papier (« Verlet + contraintes », ou *position based dynamics*).
//!
//! C'est la même simulation que dans la version JavaScript d'origine (`book3d.js`, classe `Sheet`),
//! réécrite en Rust et compilée en WebAssembly :
//!   * la liste des « liens » (contraintes de distance) est calculée UNE fois, dans l'ordre exact de
//!     l'original, au lieu d'être redécouverte par des tests d'indices à chaque passe ;
//!   * aucun appel de fonction par lien (l'original passait par une fermeture JS 36 000 fois par pas) ;
//!   * les normales sont calculées directement sur la grille (remplace `computeVertexNormals`) ;
//!   * AUCUNE allocation : toutes les feuilles vivent dans un tableau statique. La mémoire WebAssembly
//!     ne grandit donc jamais, et le JavaScript peut lire positions et normales SANS COPIE, via des
//!     `Float32Array` posés directement sur la mémoire du module (ils servent de tampons à three.js).
//!
//! Repère (coordonnées « du livre ») : x de gauche à droite (0 = le dos), y la hauteur, z du haut
//! (-H/2) vers le bas (+H/2) de la page. Une feuille est une grille de (NS+1) × (NZ+1) points :
//! i va du dos (0) vers le bord extérieur (NS), j du haut (0) vers le bas (NZ).

#![allow(static_mut_refs)]

pub const NS: usize = 32;
pub const NZ: usize = 12;
pub const R: usize = NZ + 1;
pub const N: usize = (NS + 1) * R;
pub const H: f32 = 1.0;
pub const EPS: f32 = 0.0007;
/// Nombre maximal de feuilles simultanées (le livre n'en laisse jamais plus de 6 en vol).
pub const MAX_SHEETS: usize = 12;
const STEP: f32 = 1.0 / 120.0;
const ITERATIONS: usize = 12;

/// Forme des deux blocs de pages : la surface sur laquelle une feuille peut se poser.
#[derive(Clone, Copy, Debug)]
pub struct Env {
    pub hl: f32,
    pub hr: f32,
    pub g: f32,
    pub rl: f32,
    pub rr: f32,
}

impl Env {
    /// Hauteur de la surface à l'abscisse x (bloc droit si x ≥ 0, gauche sinon).
    #[inline]
    pub fn floor(&self, x: f32) -> f32 {
        if x >= 0.0 {
            self.hr - (self.hr - self.g.min(self.hr)) * (-x / self.rr).exp()
        } else {
            self.hl - (self.hl - self.g.min(self.hl)) * (x / self.rl).exp()
        }
    }
}

/* ----- Liste des liens, construite une seule fois ----- */

/// Longueurs de repos possibles, indexées par `Link::rest`.
const REST_DX: u8 = 0;
const REST_DZ: u8 = 1;
const REST_DIAG: u8 = 2;
const REST_2DX: u8 = 3;
const REST_2DZ: u8 = 4;
const REST_5DX: u8 = 5;
const REST_4DZ: u8 = 6;
/// Raideur : 0 = rigide (le papier ne s'étire pas), 1 = pliure locale, 2 = rigidité de plaque.
const K_RIGID: u8 = 0;
const K_BEND: u8 = 1;
const K_PLATE: u8 = 2;

#[derive(Clone, Copy)]
struct Link {
    a: u16,
    b: u16,
    rest: u8,
    k: u8,
}

const fn count_links() -> usize {
    let mut n = 0;
    let mut i = 0;
    while i <= NS {
        let mut j = 0;
        while j <= NZ {
            if i < NS { n += 1; }
            if j < NZ { n += 1; }
            if i < NS && j < NZ { n += 2; }
            if i + 2 <= NS { n += 1; }
            if j + 2 <= NZ { n += 1; }
            if i + 5 <= NS { n += 1; }
            if j + 4 <= NZ { n += 1; }
            j += 1;
        }
        i += 1;
    }
    n
}
const LINK_COUNT: usize = count_links();

/// Même ordre que les boucles de l'original : l'ordre compte (Gauss-Seidel), on garde donc le comportement.
const fn build_links() -> [Link; LINK_COUNT] {
    let mut out = [Link { a: 0, b: 0, rest: 0, k: 0 }; LINK_COUNT];
    let mut n = 0;
    let mut i = 0;
    while i <= NS {
        let mut j = 0;
        while j <= NZ {
            let k = (i * R + j) as u16;
            let r = R as u16;
            if i < NS { out[n] = Link { a: k, b: k + r, rest: REST_DX, k: K_RIGID }; n += 1; }
            if j < NZ { out[n] = Link { a: k, b: k + 1, rest: REST_DZ, k: K_RIGID }; n += 1; }
            if i < NS && j < NZ {
                out[n] = Link { a: k, b: k + r + 1, rest: REST_DIAG, k: K_RIGID }; n += 1;
                out[n] = Link { a: k + 1, b: k + r, rest: REST_DIAG, k: K_RIGID }; n += 1;
            }
            if i + 2 <= NS { out[n] = Link { a: k, b: k + 2 * r, rest: REST_2DX, k: K_BEND }; n += 1; }
            if j + 2 <= NZ { out[n] = Link { a: k, b: k + 2, rest: REST_2DZ, k: K_BEND }; n += 1; }
            if i + 5 <= NS { out[n] = Link { a: k, b: k + 5 * r, rest: REST_5DX, k: K_PLATE }; n += 1; }
            if j + 4 <= NZ { out[n] = Link { a: k, b: k + 4, rest: REST_4DZ, k: K_PLATE }; n += 1; }
            j += 1;
        }
        i += 1;
    }
    out
}
static LINKS: [Link; LINK_COUNT] = build_links();

/* ----- Une feuille ----- */

pub struct Sheet {
    /// Positions (x, y, z) de chaque point — lues directement par three.js.
    pub pos: [f32; N * 3],
    /// Positions au pas précédent : la différence avec `pos` EST la vitesse.
    pub prev: [f32; N * 3],
    /// Normales (pour l'éclairage) — lues directement par three.js.
    pub nor: [f32; N * 3],
    /// Mobilité de chaque point : 0 = fixe (le dos, les points pincés), 1 = libre.
    pub w: [f32; N],
    pub held: i32,
    grip: [u16; 5],
    grip_n: usize,
    hx: f32,
    hy: f32,
    tx: f32,
    ty: f32,
    acc: f32,
    pub still: f32,
    pub mean_x: f32,
}

impl Sheet {
    pub const fn new() -> Self {
        let mut s = Self::zeroed();
        s.held = -1;
        s
    }

    /// Feuille entièrement à zéro (le tableau statique ne pèse alors rien dans le fichier .wasm).
    const fn zeroed() -> Self {
        Sheet {
            pos: [0.0; N * 3],
            prev: [0.0; N * 3],
            nor: [0.0; N * 3],
            w: [0.0; N],
            held: 0,
            grip: [0; 5],
            grip_n: 0,
            hx: 0.0,
            hy: 0.0,
            tx: 0.0,
            ty: 0.0,
            acc: 0.0,
            still: 0.0,
            mean_x: 0.0,
        }
    }

    /// Pose la feuille à plat, immobile, sur un côté (side 0 : à droite, 1 : à gauche).
    pub fn reset(&mut self, width: f32, env: &Env, side: u32) {
        let sx = if side != 0 { -1.0 } else { 1.0 };
        for i in 0..=NS {
            for j in 0..=NZ {
                let k = i * R + j;
                let o = k * 3;
                let x = sx * width * (i as f32 / NS as f32);
                let y = env.floor(x) + EPS * 2.0;
                let z = ((j as f32 / NZ as f32) * 2.0 - 1.0) * H / 2.0;
                self.pos[o] = x;
                self.pos[o + 1] = y;
                self.pos[o + 2] = z;
                self.prev[o] = x;
                self.prev[o + 1] = y;
                self.prev[o + 2] = z;
                self.nor[o] = 0.0;
                self.nor[o + 1] = 1.0;
                self.nor[o + 2] = 0.0;
                self.w[k] = if i == 0 { 0.0 } else { 1.0 };
            }
        }
        self.held = -1;
        self.grip_n = 0;
        self.hx = 0.0;
        self.hy = 0.0;
        self.acc = 0.0;
        self.still = 0.0;
        self.mean_x = sx * width / 2.0;
    }

    /// Pince la feuille au point (i, j) et à `span` voisins au-dessus et en dessous (au moins 1).
    pub fn pinch(&mut self, i: usize, j: usize, span: usize) {
        self.let_go();
        let i = i.min(NS);
        let j = j.min(NZ);
        let held = i * R + j;
        self.held = held as i32;
        let span = span.clamp(1, 2) as isize;
        self.grip_n = 0;
        for d in -span..=span {
            let jj = j as isize + d;
            if jj >= 0 && jj <= NZ as isize {
                let g = (held as isize + d) as usize;
                self.grip[self.grip_n] = g as u16;
                self.grip_n += 1;
                self.w[g] = 0.0;
            }
        }
        self.hx = self.pos[held * 3];
        self.hy = self.pos[held * 3 + 1];
        self.tx = self.hx;
        self.ty = self.hy;
        self.still = 0.0;
    }

    /// Où la main veut emmener le point pincé (elle s'y rend en douceur).
    pub fn carry(&mut self, x: f32, y: f32) {
        self.tx = x;
        self.ty = y;
    }

    /// Lâche la feuille : les points pincés redeviennent libres.
    pub fn let_go(&mut self) {
        for g in &self.grip[..self.grip_n] {
            self.w[*g as usize] = 1.0;
        }
        self.grip_n = 0;
        self.held = -1;
        self.still = 0.0;
    }

    /// Avance de dt secondes, par pas fixes de 1/120 s. Renvoie vrai si au moins un pas a été fait.
    pub fn step(&mut self, dt: f32, width: f32, env: &Env, stiff: f32, push: f32, lift: f32) -> bool {
        self.acc = (self.acc + dt).min(STEP * 5.0);
        let mut ran = false;
        while self.acc >= STEP {
            self.substep(STEP, width, env, stiff, push, lift);
            self.acc -= STEP;
            ran = true;
        }
        if ran {
            self.normals();
        }
        ran
    }

    /// Un pas de simulation de h secondes.
    pub fn substep(&mut self, h: f32, width: f32, env: &Env, stiff: f32, push: f32, lift: f32) {
        let p = &mut self.pos;
        let q = &mut self.prev;
        let nr = &self.nor;
        let w = &self.w;
        let dx = width / NS as f32;
        let dz = H / NZ as f32;
        let diag = (dx * dx + dz * dz).sqrt();
        let rest = [dx, dz, diag, 2.0 * dx, 2.0 * dz, 5.0 * dx, 4.0 * dz];
        let bend = 0.25 + 0.7 * stiff;
        let plate = 0.1 + 0.6 * stiff;
        let kval = [1.0f32, bend, plate];
        let yr = env.g.min(env.hr).min(env.hl) + lift; // hauteur de la charnière (le dos)
        let grav = 21.0 * h * h;
        let air = 1.0 - (-9.5 * h).exp();
        let drag = (-0.5 * h).exp();
        let held = self.held;

        // 1) La main se rapproche en douceur de l'endroit demandé.
        if held >= 0 {
            self.hx += (self.tx - self.hx) * 0.22;
            self.hy += (self.ty - self.hy) * 0.22;
        }

        // 2) Inertie, poids, et freinage par l'air (fort perpendiculairement à la feuille).
        let mut speed = 0.0f32;
        let mut sum_x = 0.0f32;
        let push_h = push * h * h;
        for k in R..N {
            let o = k * 3;
            if w[k] == 0.0 {
                q[o] = p[o];
                q[o + 1] = p[o + 1];
                q[o + 2] = p[o + 2];
                sum_x += p[o];
                continue;
            }
            let (mut vx, mut vy, mut vz) = (p[o] - q[o], p[o + 1] - q[o + 1], p[o + 2] - q[o + 2]);
            let vn = (vx * nr[o] + vy * nr[o + 1] + vz * nr[o + 2]) * air;
            vx = (vx - nr[o] * vn) * drag;
            vy = (vy - nr[o + 1] * vn) * drag;
            vz = (vz - nr[o + 2] * vn) * drag;
            let v2 = vx * vx + vy * vy + vz * vz;
            if v2 > speed {
                speed = v2;
            }
            q[o] = p[o];
            q[o + 1] = p[o + 1];
            q[o + 2] = p[o + 2];
            p[o] += vx + push_h;
            p[o + 1] += vy - grav;
            p[o + 2] += vz;
            sum_x += p[o];
        }
        self.mean_x = sum_x / (N - R) as f32;

        // 3) Contraintes : le papier ne s'étire pas, résiste à la pliure, se pose sur les pages.
        let mut high = 0.0f32;
        for _ in 0..ITERATIONS {
            if held >= 0 {
                for g in &self.grip[..self.grip_n] {
                    let o = *g as usize * 3;
                    p[o] = self.hx;
                    p[o + 1] = self.hy;
                }
            }
            for l in LINKS.iter() {
                let (a, b) = (l.a as usize, l.b as usize);
                // SAFETY : les indices des liens sont < N (vérifié par le test `link_list_matches_original_loops`),
                // et `pos` contient N * 3 valeurs.
                unsafe {
                    let (wa, wb) = (*w.get_unchecked(a), *w.get_unchecked(b));
                    let ws = wa + wb;
                    if ws == 0.0 {
                        continue;
                    }
                    let pa = p.as_mut_ptr().add(a * 3);
                    let pb = p.as_mut_ptr().add(b * 3);
                    let ex = *pb - *pa;
                    let ey = *pb.add(1) - *pa.add(1);
                    let ez = *pb.add(2) - *pa.add(2);
                    let mut d = (ex * ex + ey * ey + ez * ez).sqrt();
                    if d == 0.0 {
                        d = 1e-9;
                    }
                    let c = *kval.get_unchecked(l.k as usize) * (d - *rest.get_unchecked(l.rest as usize)) / (d * ws);
                    let (ca, cb) = (c * wa, c * wb);
                    *pa += ex * ca;
                    *pa.add(1) += ey * ca;
                    *pa.add(2) += ez * ca;
                    *pb -= ex * cb;
                    *pb.add(1) -= ey * cb;
                    *pb.add(2) -= ez * cb;
                }
            }
            high = 0.0;
            for k in R..N {
                if w[k] == 0.0 {
                    continue;
                }
                let o = k * 3;
                // Tenue sur toute la longueur du dos : la feuille ne glisse pas vers le haut ou le bas.
                let row = (k % R) as f32 / NZ as f32;
                p[o + 2] += (row * 2.0 - 1.0) * H / 2.0 * 0.3 - p[o + 2] * 0.3;
                // Aucun point ne s'éloigne du dos plus que la longueur de papier qui l'en sépare.
                let reach = dx * (k / R) as f32;
                let ex = p[o];
                let ey = p[o + 1] - yr;
                let d = (ex * ex + ey * ey).sqrt();
                if d > reach {
                    let c = reach / d;
                    p[o] = ex * c;
                    p[o + 1] = yr + ey * c;
                }
                // Contact : la feuille se pose sur les pages (et y frotte un peu).
                let fl = env.floor(p[o]) + lift;
                if p[o + 1] < fl {
                    p[o + 1] = fl;
                    q[o + 1] = fl;
                    q[o] += (p[o] - q[o]) * 0.35;
                    q[o + 2] += (p[o + 2] - q[o + 2]) * 0.35;
                } else if p[o + 1] - fl > high {
                    high = p[o + 1] - fl;
                }
            }
        }
        // 4) La ligne du dos reste collée à la reliure.
        for j in 0..R {
            let o = j * 3;
            let z = ((j as f32 / NZ as f32) * 2.0 - 1.0) * H / 2.0;
            p[o] = 0.0;
            p[o + 1] = yr;
            p[o + 2] = z;
            q[o] = 0.0;
            q[o + 1] = yr;
            q[o + 2] = z;
        }
        // 5) Au repos : couchée et presque immobile.
        if held < 0 && high < 0.03 && speed < 6e-6 {
            self.still += h;
        } else {
            self.still = 0.0;
        }
    }

    /// Normales des sommets : somme des normales des triangles voisins (pondérées par leur aire),
    /// exactement comme `computeVertexNormals` de three.js pour ce maillage, mais sans parcours générique.
    pub fn normals(&mut self) {
        let p = &self.pos;
        let nr = &mut self.nor;
        nr.fill(0.0);
        #[inline(always)]
        fn add(nr: &mut [f32], k: usize, n: [f32; 3]) {
            let o = k * 3;
            nr[o] += n[0];
            nr[o + 1] += n[1];
            nr[o + 2] += n[2];
        }
        #[inline(always)]
        fn tri(p: &[f32], a: usize, b: usize, c: usize) -> [f32; 3] {
            // three.js : (C - B) × (A - B)
            let (oa, ob, oc) = (a * 3, b * 3, c * 3);
            let cb = [p[oc] - p[ob], p[oc + 1] - p[ob + 1], p[oc + 2] - p[ob + 2]];
            let ab = [p[oa] - p[ob], p[oa + 1] - p[ob + 1], p[oa + 2] - p[ob + 2]];
            [cb[1] * ab[2] - cb[2] * ab[1], cb[2] * ab[0] - cb[0] * ab[2], cb[0] * ab[1] - cb[1] * ab[0]]
        }
        for i in 0..NS {
            for j in 0..NZ {
                let a = i * R + j;
                let b = a + 1;
                let c = a + R;
                let d = c + 1;
                let n1 = tri(p, a, b, c);
                add(nr, a, n1);
                add(nr, b, n1);
                add(nr, c, n1);
                let n2 = tri(p, c, b, d);
                add(nr, c, n2);
                add(nr, b, n2);
                add(nr, d, n2);
            }
        }
        for k in 0..N {
            let o = k * 3;
            let l = (nr[o] * nr[o] + nr[o + 1] * nr[o + 1] + nr[o + 2] * nr[o + 2]).sqrt();
            if l > 0.0 {
                nr[o] /= l;
                nr[o + 1] /= l;
                nr[o + 2] /= l;
            }
        }
    }

    /// Empêche cette feuille de traverser `other`, tournée juste avant (tours de page rapides).
    pub fn stay_behind(&mut self, other: &Sheet, yr: f32) {
        let p = &mut self.pos;
        let q = &mut self.prev;
        let a = &other.pos;
        for k in R..N {
            let o = k * 3;
            let limit = ((a[o + 1] - yr).atan2(a[o]) - 0.03).max(0.0);
            let ey = p[o + 1] - yr;
            let ang = ey.atan2(p[o]);
            if ang > limit {
                let r = (p[o] * p[o] + ey * ey).sqrt();
                p[o] = r * limit.cos();
                p[o + 1] = yr + r * limit.sin();
                q[o] = p[o];
                q[o + 1] = p[o + 1];
            }
        }
    }
}

impl Default for Sheet {
    fn default() -> Self {
        Self::new()
    }
}

/* ==========================================================================================
   Interface WebAssembly : de simples fonctions `extern "C"` (aucun outil de liaison nécessaire).
   Les feuilles sont désignées par leur numéro dans le tableau statique SHEETS.
   ========================================================================================== */

static mut SHEETS: [Sheet; MAX_SHEETS] = [const { Sheet::zeroed() }; MAX_SHEETS];

#[inline]
fn sheet(id: u32) -> &'static mut Sheet {
    // SAFETY : le module WebAssembly n'a qu'un fil d'exécution ; les identifiants sont bornés.
    unsafe { &mut SHEETS[(id as usize).min(MAX_SHEETS - 1)] }
}

#[no_mangle]
pub extern "C" fn grid_ns() -> u32 { NS as u32 }
#[no_mangle]
pub extern "C" fn grid_nz() -> u32 { NZ as u32 }
#[no_mangle]
pub extern "C" fn max_sheets() -> u32 { MAX_SHEETS as u32 }
#[no_mangle]
pub extern "C" fn pos_ptr(id: u32) -> *const f32 { sheet(id).pos.as_ptr() }
#[no_mangle]
pub extern "C" fn nor_ptr(id: u32) -> *const f32 { sheet(id).nor.as_ptr() }

#[no_mangle]
pub extern "C" fn sheet_reset(id: u32, width: f32, hl: f32, hr: f32, g: f32, rl: f32, rr: f32, side: u32) {
    sheet(id).reset(width, &Env { hl, hr, g, rl, rr }, side);
}
#[no_mangle]
pub extern "C" fn sheet_pinch(id: u32, i: u32, j: u32, span: u32) { sheet(id).pinch(i as usize, j as usize, span as usize); }
#[no_mangle]
pub extern "C" fn sheet_carry(id: u32, x: f32, y: f32) { sheet(id).carry(x, y); }
#[no_mangle]
pub extern "C" fn sheet_let_go(id: u32) { sheet(id).let_go(); }
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sheet_step(id: u32, dt: f32, width: f32, hl: f32, hr: f32, g: f32, rl: f32, rr: f32, stiff: f32, push: f32, lift: f32) -> u32 {
    sheet(id).step(dt, width, &Env { hl, hr, g, rl, rr }, stiff, push, lift) as u32
}
#[no_mangle]
pub extern "C" fn sheet_stay_behind(id: u32, other: u32, yr: f32) {
    if id == other { return; }
    // SAFETY : deux feuilles distinctes du tableau statique.
    let (a, b) = unsafe { (&mut *(&raw mut SHEETS[id as usize]), &*(&raw const SHEETS[other as usize])) };
    a.stay_behind(b, yr);
}
#[no_mangle]
pub extern "C" fn sheet_mean_x(id: u32) -> f32 { sheet(id).mean_x }
#[no_mangle]
pub extern "C" fn sheet_still(id: u32) -> f32 { sheet(id).still }
#[no_mangle]
pub extern "C" fn sheet_held(id: u32) -> i32 { sheet(id).held }

#[cfg(test)]
mod tests {
    use super::*;

    const W: f32 = 0.69;
    fn env() -> Env {
        // Un livre ouvert au milieu : deux blocs de même épaisseur.
        let (hl, hr) = (0.05f32, 0.05f32);
        let g = 0.014f32.max(0.55 * hl.min(hr));
        let r = 0.035 * W + 0.9 * (hl - g.min(hl));
        Env { hl, hr, g, rl: r, rr: r }
    }
    fn finite(s: &Sheet) -> bool { s.pos.iter().chain(s.nor.iter()).all(|v| v.is_finite()) }

    #[test]
    fn link_list_matches_original_loops() {
        // 33×13 points : 32×13 + 33×12 liens directs, 2×32×12 diagonales, et les liens de pliure.
        let direct = NS * R + (NS + 1) * NZ + 2 * NS * NZ;
        let bend = (NS - 1) * R + (NS + 1) * (NZ - 1) + (NS - 4) * R + (NS + 1) * (NZ - 3);
        assert_eq!(LINK_COUNT, direct + bend);
        assert!(LINKS.iter().all(|l| (l.a as usize) < N && (l.b as usize) < N));
    }

    #[test]
    fn rest_pose_is_flat_and_stays_still() {
        let mut s = Box::new(Sheet::new());
        let e = env();
        s.reset(W, &e, 0);
        for _ in 0..240 { s.step(1.0 / 60.0, W, &e, 0.5, 3.5, EPS * 3.0); }
        assert!(finite(&s));
        assert!(s.still > 0.05, "a sheet lying on the book must come to rest (still = {})", s.still);
        assert!(s.mean_x > 0.0);
    }

    /// Le geste du clic : une main invisible passe le bord par-dessus le dos, puis lâche.
    fn turn(stiff: f32) -> Box<Sheet> {
        let mut s = Box::new(Sheet::new());
        let e = env();
        s.reset(W, &e, 0);
        s.pinch(NS, NZ / 2, 2);
        let yr = e.g.min(e.hl).min(e.hr);
        let dur = 0.62f32;
        let mut t = 0.0f32;
        let dt = 1.0 / 60.0;
        while t < 1.0 {
            t = (t + dt / dur).min(1.0);
            let ease = 1.3 * t - 0.3 * t * t * t;
            let ang = 0.76 * std::f32::consts::PI * ease;
            s.carry(W * ang.cos(), yr + W * ang.sin() * 0.97);
            s.step(dt, W, &e, stiff, 0.0, EPS * 3.0);
        }
        s.let_go();
        for _ in 0..240 {
            let push = if s.mean_x < 0.0 { -3.5 } else { 3.5 };
            s.step(dt, W, &e, stiff, push, EPS * 3.0);
        }
        s
    }

    #[test]
    fn a_led_turn_lands_on_the_left() {
        for stiff in [0.0, 0.5, 1.0] {
            let s = turn(stiff);
            assert!(finite(&s));
            assert!(s.mean_x < -W * 0.3, "stiff {stiff}: sheet should lie on the left, mean_x = {}", s.mean_x);
            assert!(s.still > 0.0, "stiff {stiff}: sheet should settle");
        }
    }

    #[test]
    fn paper_does_not_stretch() {
        let s = turn(0.5);
        // La distance entre le dos et le bord extérieur ne dépasse jamais la largeur de la page.
        for j in 0..R {
            let o = (NS * R + j) * 3;
            let r0 = (j) * 3;
            let d = ((s.pos[o] - s.pos[r0]).powi(2) + (s.pos[o + 1] - s.pos[r0 + 1]).powi(2)).sqrt();
            assert!(d <= W * 1.02, "row {j}: edge {d} farther than page width");
        }
    }

    #[test]
    fn released_before_the_fold_falls_back() {
        let mut s = Box::new(Sheet::new());
        let e = env();
        s.reset(W, &e, 0);
        s.pinch(NS, NZ / 2, 1);
        let yr = e.g.min(e.hl).min(e.hr);
        for _ in 0..30 {
            s.carry(W * 0.6, yr + W * 0.5);
            s.step(1.0 / 60.0, W, &e, 0.5, 0.0, EPS * 3.0);
        }
        s.let_go();
        for _ in 0..240 {
            let push = if s.mean_x < 0.0 { -3.5 } else { 3.5 };
            s.step(1.0 / 60.0, W, &e, 0.5, push, EPS * 3.0);
        }
        assert!(s.mean_x > W * 0.3, "mean_x = {}", s.mean_x);
    }

    #[test]
    fn normals_point_up_when_flat() {
        let mut s = Box::new(Sheet::new());
        let e = env();
        s.reset(W, &e, 0);
        s.normals();
        let up = (0..N).filter(|k| s.nor[k * 3 + 1] > 0.99).count();
        assert!(up > N * 9 / 10);
    }

    #[test]
    fn stay_behind_keeps_order() {
        let a = turn(0.5);
        let mut b = Box::new(Sheet::new());
        let e = env();
        b.reset(W, &e, 0);
        let yr = e.g.min(e.hl).min(e.hr);
        b.stay_behind(&a, yr);
        assert!(finite(&b));
    }
}
