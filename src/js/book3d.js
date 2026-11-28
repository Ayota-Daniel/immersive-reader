/* ============================================================================================
   Immersive Reader — book3d.js : LE LIVRE EN 3D
   ============================================================================================

   C'est le cœur de l'application. Ce fichier construit et anime, avec three.js :
     • le bureau (une grande surface texturée) et la tasse posée dessus ;
     • le livre relié : deux blocs de pages (gauche et droite) posés sur deux plats de couverture,
       articulés autour d'un dos ;
     • les feuilles « en vol » : quand on tourne une page, une feuille indépendante se détache du bloc
       et est SIMULÉE physiquement (poids, raideur du papier, résistance de l'air, contact avec le livre) ;
     • la caméra (angle de vue, zoom, déplacement, léger flottement avec la souris) ;
     • la lumière : soleil doux le jour, veilleuse chaude (lampe orientable, mode « torche ») la nuit.

   REPÈRE 3D (coordonnées « du livre ») :
     x : de gauche à droite, 0 = le dos du livre. Les pages de droite ont x > 0, celles de gauche x < 0.
     y : la hauteur au-dessus du bureau.
     z : de haut en bas de la page (z = -H/2 : haut de la page, z = +H/2 : bas de la page).
   La hauteur d'une page vaut H = 1 ; sa largeur W dépend des proportions du livre ouvert (≈ 0,7).

   FEUILLETS (« leaves ») : un feuillet k porte deux pages logiques, 2k (recto) et 2k+1 (verso).
   Le feuillet 0 est le plat de couverture avant, le dernier est le plat arrière.
   `leftCount` feuillets sont posés à gauche, `rightCount` à droite ; les autres sont en vol.

   SENS DE LECTURE : tout est modélisé comme un livre occidental (de gauche à droite). Un manga
   (de droite à gauche) est exactement le même modèle passé dans un miroir (`this.mirror`), avec les
   images des pages retournées pour rester lisibles.

   BOUCLE D'ANIMATION : `loop()` n'est appelée que lorsqu'il se passe quelque chose (`invalidate()`).
   Quand tout est immobile, plus aucune image n'est calculée : l'application ne consomme rien au repos.

   VERSION TAURI / RUST — ce qui a changé pour la rapidité :
     • la physique du papier (classe Sheet) est en Rust compilé en WebAssembly (physics/src/lib.rs),
       ~16× plus rapide ; three.js lit ses positions et normales sans copie ;
     • ombres « PCF soft » au lieu de « VSM » (qui floutait la carte d'ombre à chaque image) ;
     • le cadrage de la caméra (recherche par dichotomie) est mis en cache au lieu d'être refait
       deux fois par image ; la position du canvas n'est plus relue à chaque mouvement de souris.
   ============================================================================================ */
(function () {
  'use strict';
  const F = (window.Reader = window.Reader || {});
  const T = window.THREE;

  /* ----- Dimensions et finesse des maillages ----- */
  const H = 1;          // hauteur d'une page (unité de référence de toute la scène)
  const OV = 0.016;     // débord des plats de couverture au-delà des pages
  const CT = 0.014;     // épaisseur d'un plat de couverture (carton)
  const NX = 22;        // nombre de segments sur le dessus d'un bloc de pages (pour la courbure vers le dos)
  const NS = 32;        // feuille en vol : nombre de segments du dos vers le bord extérieur
  const NZ = 12;        // feuille en vol : nombre de segments du haut vers le bas
  const EPS = 0.0007;   // petit décalage vertical qui évite que deux surfaces superposées « clignotent » (z-fighting)
  const PI = Math.PI;

  /* ----- Petites fonctions mathématiques utilisées partout ----- */
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));          // borne v entre a et b
  const lerp = (a, b, t) => a + (b - a) * t;                        // interpolation linéaire : t=0 → a, t=1 → b
  const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }; // transition douce de 0 à 1
  const easeIO = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2); // accélère puis ralentit (ouverture du livre)
  const crease = (u) => 0.2 * Math.exp(-u / 0.05); // assombrissement des pages là où elles plongent dans la reliure
  // Rapproche « cur » de « target » en douceur, indépendamment du nombre d'images par seconde.
  // rate = vitesse de rapprochement ; dt = temps écoulé depuis l'image précédente (en secondes).
  const damp = (cur, target, rate, dt) => target + (cur - target) * Math.exp(-rate * dt);

  /**
   * Ombres adoucies sur le papier : une ombre ne retire au plus que `k` de la lumière directe.
   * Le papier est translucide et la pièce renvoie de la lumière : sans cela, la feuille qu'on tourne
   * noircissait presque toute la page de dessous (surtout la nuit, où la lampe est seule à éclairer).
   */
  function softShadows(mat, k, paper) {
    const chunk = T.ShaderChunk.lights_fragment_begin.replace(/directLight\.color \*= (.+?) : 1\.0;/g, `directLight.color *= mix( 1.0, ( $1 : 1.0 ), ${k.toFixed(2)} );`);
    // paper : éclairage du papier. Il diffuse et laisse passer un peu de lumière : une face tournée
    // à l'opposé de la lampe reste claire (au lieu de noircir), et le passage de la face éclairée à
    // la face à contre-jour est continu — plus de marbrures sombres sur une feuille qui se lève.
    // Même formule pour les pages posées et les feuilles en vol : aucun saut de teinte à l'atterrissage.
    const lambert = T.ShaderChunk.lights_lambert_pars_fragment.replace(
      'float dotNL = saturate( dot( geometry.normal, directLight.direction ) );',
      'float dotNL = dot( geometry.normal, directLight.direction ); dotNL = dotNL >= 0.0 ? 0.25 + 0.75 * dotNL : 0.25 + 0.2 * dotNL;');
    mat.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace('#include <lights_fragment_begin>', chunk);
      if (paper) sh.fragmentShader = sh.fragmentShader.replace('#include <lights_lambert_pars_fragment>', lambert);
    };
    mat.customProgramCacheKey = () => 'soft-shadow-' + k + (paper ? '-paper' : '');
    return mat;
  }
  const PAPER_SHADOW = 0.5;

  /** Texture de la tranche du bloc de pages : de fines lignes beiges légèrement irrégulières (les feuilles empilées). */
  function edgeTexture() {
    const c = document.createElement('canvas');
    c.width = 8;
    c.height = 128;
    const g = c.getContext('2d');
    for (let y = 0; y < c.height; y++) {
      const v = 226 + Math.floor(Math.random() * 20);
      g.fillStyle = `rgb(${v},${v - 4},${v - 16})`;
      g.fillRect(0, y, c.width, 1);
    }
    const t = new T.CanvasTexture(c);
    t.encoding = T.sRGBEncoding;
    t.wrapS = t.wrapT = T.RepeatWrapping;
    t.anisotropy = 4;
    return t;
  }

  /* ==========================================================================================
     STACK : un côté du livre ouvert
     = un plat de couverture + un bloc de papier + la page visible posée dessus.
     sign = +1 pour le côté droit, -1 pour le côté gauche.
     Le dessus du bloc n'est pas plat : près du dos, les pages plongent vers la reliure (courbe
     exponentielle), comme dans un vrai livre broché.
     ========================================================================================== */
  class Stack {
    constructor(book, sign) {
      this.sign = sign;
      this.group = new T.Group();
      const n = NX + 1;

      // Dessus du bloc : une bande de (NX+1) × 2 sommets ; la texture de la page visible y est plaquée.
      const tg = (this.topGeo = new T.BufferGeometry());
      tg.setAttribute('position', new T.BufferAttribute(new Float32Array(n * 2 * 3), 3));
      tg.setAttribute('normal', new T.BufferAttribute(new Float32Array(n * 2 * 3), 3));
      tg.setAttribute('uv', new T.BufferAttribute(new Float32Array(n * 2 * 2), 2));
      tg.setAttribute('color', new T.BufferAttribute(new Float32Array(n * 2 * 3), 3));
      const idx = [];
      for (let i = 0; i < NX; i++) {
        const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
        if (sign > 0) idx.push(a, b, c, c, b, d); else idx.push(a, c, b, c, d, b);
      }
      tg.setIndex(idx);
      this.topMat = softShadows(new T.MeshLambertMaterial({ map: book.tex.blank, vertexColors: true }), PAPER_SHADOW, true);
      this.top = new T.Mesh(tg, this.topMat);
      this.top.receiveShadow = true;
      this.top.frustumCulled = false;

      // Tranches du papier : bande du bas, bande du haut, et la tranche extérieure (gouttière).
      const ev = n * 4 + 4;
      const eg = (this.edgeGeo = new T.BufferGeometry());
      eg.setAttribute('position', new T.BufferAttribute(new Float32Array(ev * 3), 3));
      eg.setAttribute('uv', new T.BufferAttribute(new Float32Array(ev * 2), 2));
      const en = new Float32Array(ev * 3);
      for (let i = 0; i < n * 2; i++) en[i * 3 + 2] = 1;
      for (let i = n * 2; i < n * 4; i++) en[i * 3 + 2] = -1;
      for (let i = n * 4; i < ev; i++) en[i * 3] = sign;
      eg.setAttribute('normal', new T.BufferAttribute(en, 3));
      const eidx = [];
      for (let s = 0; s < 2; s++) {
        for (let i = 0; i < NX; i++) {
          const a = s * n * 2 + i * 2;
          eidx.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
        }
      }
      const f = n * 4;
      eidx.push(f, f + 1, f + 2, f + 2, f + 1, f + 3);
      eg.setIndex(eidx);
      this.edge = new T.Mesh(eg, book.edgeMat);
      this.edge.receiveShadow = true;
      this.edge.frustumCulled = false;

      // Le plat de couverture (simple boîte mise à l'échelle).
      this.board = new T.Mesh(book.boxGeo, book.coverMat);
      this.board.receiveShadow = true;
      // Boîte invisible qui ne sert qu'à projeter l'ombre du bloc de pages sur le bureau.
      this.proxy = new T.Mesh(book.boxGeo, book.proxyMat);
      this.proxy.castShadow = true;
      this.group.add(this.top, this.edge, this.board, this.proxy);

      if (sign < 0) {
        // Face extérieure de la couverture avant : c'est elle qu'on voit quand le livre est fermé.
        const cg = (this.coverGeo = new T.BufferGeometry());
        cg.setAttribute('position', new T.BufferAttribute(new Float32Array(12), 3));
        cg.setAttribute('normal', new T.BufferAttribute(new Float32Array([0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0]), 3));
        cg.setAttribute('uv', new T.BufferAttribute(new Float32Array(8), 2));
        cg.setIndex([0, 2, 1, 2, 3, 1]);
        this.coverMat = new T.MeshLambertMaterial({ map: book.tex.blank, side: T.DoubleSide });
        this.cover = new T.Mesh(cg, this.coverMat);
        this.cover.frustumCulled = false;
        this.group.add(this.cover);
      }
    }

    /**
     * Recalcule la forme du bloc à chaque image.
     *   W : largeur d'une page       h : hauteur (épaisseur) du bloc
     *   g : hauteur des pages au fond de la reliure
     *   r : largeur de la zone où les pages s'incurvent vers le dos
     *   o : ouverture du livre (0 = fermé, 1 = ouvert à plat)
     *   flip : vrai pour un manga (les images sont retournées)
     */
    update(W, h, g, r, o, flip) {
      const s = this.sign, n = NX + 1;
      const pos = this.topGeo.attributes.position.array;
      const nor = this.topGeo.attributes.normal.array;
      const uv = this.topGeo.attributes.uv.array;
      const col = this.topGeo.attributes.color.array;
      const ep = this.edgeGeo.attributes.position.array;
      const eu = this.edgeGeo.attributes.uv.array;
      const depth = o * (h - Math.min(g, h));
      const VS = 1 / 0.05;
      for (let i = 0; i < n; i++) {
        // Les sommets sont plus serrés près du dos (puissance 1,7) : c'est là que la courbure est forte.
        const x = W * Math.pow(i / NX, 1.7);
        const ex = Math.exp(-x / r);
        const y = h - depth * ex;               // hauteur de la page à cette distance du dos
        const slope = (depth / r) * ex;         // pente, pour calculer la normale (l'éclairage)
        const inv = 1 / Math.hypot(slope, 1);
        for (let j = 0; j < 2; j++) {
          const k = i * 2 + j;
          pos[k * 3] = s * x;
          pos[k * 3 + 1] = y + EPS;
          pos[k * 3 + 2] = j ? H / 2 : -H / 2;
          nor[k * 3] = -s * slope * inv;
          nor[k * 3 + 1] = inv;
          nor[k * 3 + 2] = 0;
          let u = s > 0 ? x / W : 1 - x / W;
          if (flip) u = 1 - u;
          uv[k * 2] = u;
          uv[k * 2 + 1] = j ? 0 : 1;
          col[k * 3] = col[k * 3 + 1] = col[k * 3 + 2] = 1 - o * crease(x / W);
        }
        for (let b = 0; b < 2; b++) {
          const k = b * n * 2 + i * 2;
          const z = b ? -H / 2 : H / 2;
          ep[k * 3] = s * x; ep[k * 3 + 1] = CT; ep[k * 3 + 2] = z;
          ep[k * 3 + 3] = s * x; ep[k * 3 + 4] = y; ep[k * 3 + 5] = z;
          eu[k * 2] = x * 3; eu[k * 2 + 1] = CT * VS;
          eu[k * 2 + 2] = x * 3; eu[k * 2 + 3] = y * VS;
        }
      }
      const f = n * 4;
      const fz = [-H / 2, -H / 2, H / 2, H / 2];
      for (let q = 0; q < 4; q++) {
        const k = f + q;
        ep[k * 3] = s * W;
        ep[k * 3 + 1] = q % 2 ? h : CT;
        ep[k * 3 + 2] = fz[q];
        eu[k * 2] = fz[q] * 3;
        eu[k * 2 + 1] = (q % 2 ? h : CT) * VS;
      }
      this.topGeo.attributes.position.needsUpdate = true;
      this.topGeo.attributes.normal.needsUpdate = true;
      this.topGeo.attributes.uv.needsUpdate = true;
      this.topGeo.attributes.color.needsUpdate = true;
      this.edgeGeo.attributes.position.needsUpdate = true;
      this.edgeGeo.attributes.uv.needsUpdate = true;

      this.board.position.set((s * (W + OV)) / 2, CT / 2, 0);
      this.board.scale.set(W + OV, CT, H + 2 * OV);
      // La boîte d'ombre s'arrête avant la reliure quand le livre est ouvert : sinon un bloc projetterait
      // une ombre dure en travers de lui-même ou de l'autre page.
      const inset = o * clamp(3 * r, 0.1 * W, 0.6 * W);
      const ph = Math.max(0.004, h - depth * Math.exp(-inset / r) - 0.003);
      this.proxy.position.set(s * (inset + (W + OV - inset) / 2), ph / 2, 0);
      this.proxy.scale.set(W + OV - inset - 0.006, ph, H + 2 * OV - 0.006);

      if (this.cover) {
        const cp = this.coverGeo.attributes.position.array;
        const cu = this.coverGeo.attributes.uv.array;
        const xs = [-(W + OV), -(W + OV), 0, 0];
        const zs = [-(H / 2 + OV), H / 2 + OV, -(H / 2 + OV), H / 2 + OV];
        for (let q = 0; q < 4; q++) {
          cp[q * 3] = xs[q]; cp[q * 3 + 1] = -EPS; cp[q * 3 + 2] = zs[q];
          const u = -xs[q] / (W + OV);
          cu[q * 2] = flip ? 1 - u : u;
          cu[q * 2 + 1] = q % 2 ? 0 : 1;
        }
        this.coverGeo.attributes.position.needsUpdate = true;
        this.coverGeo.attributes.uv.needsUpdate = true;
      }
    }
  }

  /* ==========================================================================================
     SHEET : une feuille de papier en vol (la page qu'on est en train de tourner)
     Maillage de (NS+1) × (NZ+1) points. Deux matériaux partagent les mêmes points :
     matA affiche le recto (face avant), matB le verso (face arrière).

     La simulation elle-même (inertie, gravité, air, liens, contact, prise à la main) est dans le
     module WebAssembly (physics/src/lib.rs, chargé par physics.js). Les positions et normales que
     three.js envoie à la carte graphique SONT les tableaux de la simulation : aucune copie.
     ========================================================================================== */
  class Sheet {
    constructor(book, id) {
      const P = F.phys;
      if (!P || P.NS !== NS || P.NZ !== NZ) throw new Error('physics module missing or mismatched');
      this.id = id;
      this.x = P.x;
      const count = (NS + 1) * (NZ + 1);
      this.pos = new T.BufferAttribute(P.pos(id), 3);
      this.nor = new T.BufferAttribute(P.nor(id), 3);
      this.pos.setUsage(T.DynamicDrawUsage);
      this.nor.setUsage(T.DynamicDrawUsage);
      this.uvA = new T.BufferAttribute(new Float32Array(count * 2), 2);
      this.uvB = new T.BufferAttribute(new Float32Array(count * 2), 2);
      // Couleur par sommet : la feuille s'assombrit légèrement près de la reliure.
      const cols = new Float32Array(count * 3);
      for (let i = 0; i <= NS; i++) for (let j = 0; j <= NZ; j++) { const k = (i * (NZ + 1) + j) * 3; cols[k] = cols[k + 1] = cols[k + 2] = 1 - crease(i / NS); }
      this.col = new T.BufferAttribute(cols, 3);
      const idx = [];
      for (let i = 0; i < NS; i++) {
        for (let j = 0; j < NZ; j++) {
          const a = i * (NZ + 1) + j, b = a + 1, c = a + NZ + 1, d = c + 1;
          idx.push(a, b, c, c, b, d);
        }
      }
      const index = new T.BufferAttribute(new Uint16Array(idx), 1);
      const mk = (uv) => {
        const g = new T.BufferGeometry();
        g.setAttribute('position', this.pos);
        g.setAttribute('normal', this.nor);
        g.setAttribute('uv', uv);
        g.setAttribute('color', this.col);
        g.setIndex(index);
        return g;
      };
      this.matA = softShadows(new T.MeshLambertMaterial({ map: book.tex.blank, side: T.FrontSide, vertexColors: true }), PAPER_SHADOW, true);
      this.matB = softShadows(new T.MeshLambertMaterial({ map: book.tex.blank, side: T.BackSide, vertexColors: true }), PAPER_SHADOW, true);
      this.front = new T.Mesh(mk(this.uvA), this.matA);
      this.back = new T.Mesh(mk(this.uvB), this.matB);
      this.front.castShadow = true;
      this.front.frustumCulled = this.back.frustumCulled = false;
      this.group = new T.Group();
      this.group.add(this.front, this.back);
    }

    /** Coordonnées de texture du recto et du verso. flip = vrai pour un manga (images remises à l'endroit). */
    setFlip(flip) {
      const a = this.uvA.array, b = this.uvB.array;
      for (let i = 0; i <= NS; i++) {
        for (let j = 0; j <= NZ; j++) {
          const k = (i * (NZ + 1) + j) * 2;
          const u = i / NS;
          a[k] = flip ? 1 - u : u;
          b[k] = flip ? u : 1 - u;
          a[k + 1] = b[k + 1] = 1 - j / NZ;
        }
      }
      this.uvA.needsUpdate = this.uvB.needsUpdate = true;
    }

    /** Hauteur de la surface sur laquelle la feuille peut reposer, à l'abscisse x (bloc droit ou gauche). */
    static floor(x, env) {
      if (x >= 0) return env.hR - (env.hR - Math.min(env.g, env.hR)) * Math.exp(-x / env.rR);
      return env.hL - (env.hL - Math.min(env.g, env.hL)) * Math.exp(x / env.rL);
    }

    /** Point pincé (-1 : aucun), abscisse moyenne (de quel côté elle penche), temps passé au repos. */
    get held() { return this.x.sheet_held(this.id); }
    get meanX() { return this.x.sheet_mean_x(this.id); }
    get still() { return this.x.sheet_still(this.id); }

    /** Pose la feuille à plat, immobile, sur un côté (side 0 : à droite, 1 : à gauche). */
    reset(W, env, side) {
      this.x.sheet_reset(this.id, W, env.hL, env.hR, env.g, env.rL, env.rR, side);
      this.pos.needsUpdate = this.nor.needsUpdate = true;
    }
    /** Pince la feuille au point (i, j) — i : du dos vers le bord, j : du haut vers le bas ; span : voisins pincés aussi. */
    pinch(i, j, span) { this.x.sheet_pinch(this.id, i, j, span || 1); }
    /** Indique où la main veut emmener le point pincé (elle s'y rend en douceur). */
    carry(x, y) { this.x.sheet_carry(this.id, x, y); }
    /** Lâche la feuille. */
    letGo() { this.x.sheet_let_go(this.id); }
    /**
     * Fait avancer la simulation de dt secondes (par pas fixes de 1/120 s, quel que soit l'écran).
     *   stiff : raideur du papier (0 = très souple, 1 = raide) ; push : petite poussée latérale ;
     *   lift : petit décalage en hauteur (chaque feuille en vol flotte un poil au-dessus de la précédente).
     */
    step(dt, W, env, stiff, push, lift) {
      if (this.x.sheet_step(this.id, dt, W, env.hL, env.hR, env.g, env.rL, env.rR, stiff, push, lift)) this.pos.needsUpdate = this.nor.needsUpdate = true;
    }
    /** Empêche cette feuille de traverser celle qui a été tournée juste avant (tours de page rapides). */
    stayBehind(other, yr) {
      this.x.sheet_stay_behind(this.id, other.id, yr);
      this.pos.needsUpdate = true;
    }
  }

  /* ==========================================================================================
     LE BUREAU : les matières sont dessinées une seule fois, par calcul (aucune image à charger)
     base = couleur de départ (R, V, B) ; vary = intensité des veines ; wood = dessiner du bois.
     ========================================================================================== */
  const DESKS = {
    noyer: { base: [94, 56, 37], vary: 0.2, wood: true },
    chene: { base: [181, 140, 96], vary: 0.15, wood: true },
    lin: { base: [222, 218, 205], vary: 0.03, wood: false },
    ardoise: { base: [66, 68, 72], vary: 0.09, wood: false },
  };
  const deskCache = {};   // chaque matière n'est calculée qu'une fois
  /** Fabrique la texture du bureau (noyer, chêne, lin ou ardoise), pixel par pixel. */
  function deskTexture(kind) {
    if (deskCache[kind]) return deskCache[kind];
    const spec = DESKS[kind] || DESKS.noyer;
    const S = 512, PL = 512;
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d');
    const img = g.createImageData(S, S);
    const d = img.data;
    // Pour le bois : un profil aléatoire lissé donne les veines ; une ondulation douce les fait onduler.
    const grain = [], tint = [], phase = [], joint = [];
    for (let p = 0; p < S / PL; p++) {
      const row = new Float32Array(PL);
      let v = 0.5;
      for (let i = 0; i < PL; i++) { v = clamp(v + (Math.random() - 0.5) * 0.5, 0, 1); row[i] = v; }
      for (let pass = 0; pass < 2; pass++) for (let i = 0; i < PL; i++) row[i] = (row[i] + row[(i + 1) % PL] + row[(i + PL - 1) % PL]) / 3;
      grain.push(row);
      tint.push(0.93 + Math.random() * 0.14);
      phase.push(Math.random() * 6.28);
      joint.push(Math.floor(Math.random() * S));
    }
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        let f;
        if (spec.wood) {
          const p = Math.floor(y / PL);
          const wob = 2.2 * Math.sin((x / S) * 6.283 + phase[p]) + 0.9 * Math.sin((x / S) * 6.283 * 2 + phase[p] * 2);
          const yy = (((y + wob) % PL) + PL) % PL;
          const i0 = Math.floor(yy), fr = yy - i0;
          const gr = grain[p][i0] * (1 - fr) + grain[p][(i0 + 1) % PL] * fr;
          const fine = Math.sin(yy * 2.9 + phase[p]) * 0.5 + Math.sin(yy * 1.31) * 0.5; // pores fins le long du fil du bois
          f = 1 + (gr - 0.5) * spec.vary * 2 + fine * 0.035 + (Math.random() - 0.5) * 0.04;
        } else if (kind === 'lin') {   // lin : grain très fin et trame régulière
          f = 1 + (Math.random() - 0.5) * spec.vary * 2 - (x % 3 === 0 ? 0.012 : 0) - (y % 3 === 0 ? 0.012 : 0);
        } else {                        // ardoise : taches douces
          const blot = Math.sin(x * 0.049 + 1.3) * Math.sin(y * 0.037 + 0.4) + Math.sin((x + y) * 0.0245);
          f = 1 + blot * spec.vary * 0.5 + (Math.random() - 0.5) * spec.vary;
        }
        const o = (y * S + x) * 4;
        d[o] = clamp(spec.base[0] * f, 0, 255);
        d[o + 1] = clamp(spec.base[1] * f, 0, 255);
        d[o + 2] = clamp(spec.base[2] * f, 0, 255);
        d[o + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    const t = new T.CanvasTexture(c);
    t.encoding = T.sRGBEncoding;
    t.wrapS = t.wrapT = T.RepeatWrapping;
    t.repeat.set(14, 14);       // la texture se répète sur le grand plan du bureau
    t.anisotropy = 8;
    return (deskCache[kind] = t);
  }

  /** La tasse : un profil 2D qu'on fait tourner (« lathe »), une anse en tore, et un disque de café. */
  function makeMug() {
    const g = new T.Group();
    const pts = [[0, 0], [0.165, 0], [0.186, 0.02], [0.2, 0.46], [0.186, 0.46], [0.174, 0.05], [0, 0.05]].map((p) => new T.Vector2(p[0], p[1]));
    const ceramic = new T.MeshLambertMaterial({ color: new T.Color(0xe9e1cf).convertSRGBToLinear(), side: T.DoubleSide });
    const body = new T.Mesh(new T.LatheGeometry(pts, 40), ceramic);
    const handle = new T.Mesh(new T.TorusGeometry(0.105, 0.027, 10, 28), ceramic);
    handle.position.set(0.215, 0.24, 0);
    const coffee = new T.Mesh(new T.CircleGeometry(0.18, 32), new T.MeshLambertMaterial({ color: new T.Color(0x2e1b10).convertSRGBToLinear() }));
    coffee.rotation.x = -PI / 2;
    coffee.position.y = 0.38;
    body.castShadow = handle.castShadow = true;
    body.receiveShadow = true;
    g.add(body, handle, coffee);
    g.position.set(1.22, 0, -0.66);
    g.rotation.y = -0.5;
    return g;
  }

  /* Réglages par défaut du moteur 3D (le panneau Réglages de app.js les modifie via setOptions). */
  const DEFAULTS = {
    speed: 1,        // vitesse : 0,4 contemplatif … 1 naturel … 1,6 vif
    curl: 1.3,       // souplesse du papier : 0,5 raide … 2,1 souple
    twist: 1,        // où la main invisible saisit la page (près du coin ou au milieu du bord)
    parallax: true,  // la vue dérive légèrement avec la souris
    theme: 'day',    // 'day' (jour) ou 'night' (nuit avec veilleuse)
    desk: 'noyer',   // matière du bureau
    mug: true,       // tasse visible ou non
    paper: 0.2,      // teinte du papier : 0 blanc … 1 sépia
    // veilleuse : intensité, chaleur de la couleur, largeur du halo, mode torche, vacillement de flamme
    lamp: { power: 1, warmth: 0.4, radius: 0.5, follow: false, flicker: false },
  };

  /* ==========================================================================================
     BOOK3D : la scène complète (le livre, le bureau, la lumière et l'œil qui regarde)
     C'est la seule classe utilisée par app.js. Elle prévient l'interface via des « hooks » :
       change(info) : la page affichée a changé       state(s) : 'closed' | 'opening' | 'open' | 'closing'
       turn(kind)   : une page/le livre bouge (pour le son)     cover(canvas) : la couverture est prête
     ========================================================================================== */
  class Book3D {
    constructor(canvas, hooks) {
      this.canvas = canvas;
      this.hooks = Object.assign({ change() {}, state() {}, turn() {}, cover() {} }, hooks);
      this.opt = JSON.parse(JSON.stringify(DEFAULTS));

      // Moteur de rendu WebGL : antialiasing, fond transparent, ombres douces (PCF : bien moins coûteuses que VSM).
      const r = (this.renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, stencil: false }));
      r.setClearColor(0x000000, 0);
      r.outputEncoding = T.sRGBEncoding;
      r.shadowMap.enabled = true;
      r.shadowMap.type = T.PCFSoftShadowMap;
      // La carte d'ombre n'est recalculée que si un objet ou une lampe a bougé (pas pour un simple
      // mouvement de caméra : zoom, déplacement, regard flottant).
      r.shadowMap.autoUpdate = false;
      r.shadowMap.needsUpdate = true;

      this.scene = new T.Scene();
      this.camera = new T.PerspectiveCamera(26, 1, 0.1, 60);
      this.camera.up.set(0, 0, -1);        // « le haut » de l'écran = le haut des pages
      this.fitCam = this.camera.clone();   // caméra de calcul, pour trouver la bonne distance de cadrage

      // Jour : lumière d'ambiance + soleil doux venant d'en haut à gauche (avec ombres).
      // Nuit : presque plus d'ambiance, une seule lampe chaude (SpotLight) qui éclaire le livre.
      this.amb = new T.AmbientLight(0xffffff, 0.68);
      this.sun = new T.DirectionalLight(0xffffff, 0.365);
      this.sun.position.set(-2.6, 4.6, -1.2);
      this.sun.castShadow = true;
      const sh = this.sun.shadow;
      // Carte d'ombre serrée autour du livre (2048 px pour ±1,5) : trois fois plus fine qu'avant, sinon
      // l'ombre d'une feuille qui se lève se détachait de la reliure en gros pixels flous.
      sh.mapSize.set(2048, 2048);
      sh.camera.left = sh.camera.bottom = -1.5;
      sh.camera.right = sh.camera.top = 1.5;
      sh.camera.near = 1;
      sh.camera.far = 12;
      sh.bias = -0.0006;
      sh.normalBias = 0.002;
      this.lamp = new T.SpotLight(0xffb060, 0, 0, 0.6, 0.8, 0);
      this.lamp.castShadow = false;
      const ls = this.lamp.shadow;
      ls.mapSize.set(2048, 2048);
      ls.camera.near = 0.6;
      ls.camera.far = 9;
      ls.bias = -0.0009;
      this.scene.add(this.amb, this.sun, this.lamp, this.lamp.target);
      this.night = 0;                 // 0 = jour … 1 = nuit (la transition est progressive)
      this.lampAim = new T.Vector3();
      this.clock = 0;

      this.deskMat = new T.MeshLambertMaterial({ map: deskTexture('noyer') });
      this.desk = new T.Mesh(new T.PlaneGeometry(60, 60), this.deskMat);
      this.desk.rotation.x = -PI / 2;
      this.desk.position.y = -0.001;
      this.desk.receiveShadow = true;
      this.mug = makeMug();
      this.scene.add(this.desk, this.mug);

      // Cache des images des pages (textures.js). Quand la couverture est prête, on s'en sert pour
      // teinter les plats du livre.
      this.tex = new F.PageTextures(r, (i, e) => {
        if (i === 0) this.adoptCover(e);
        this.invalidate();
      });
      this.boxGeo = new T.BoxGeometry(1, 1, 1);
      this.coverMat = softShadows(new T.MeshLambertMaterial({ color: new T.Color(0x1f3a2e).convertSRGBToLinear() }), 0.7);
      this.edgeMat = softShadows(new T.MeshLambertMaterial({ map: edgeTexture(), side: T.DoubleSide }), PAPER_SHADOW);
      this.proxyMat = new T.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
      this.paperColor = new T.Color(1, 1, 1);

      // Hiérarchie : pose (position du livre sur le bureau) → mirror (miroir pour les mangas)
      //              → inner (le livre en coordonnées « livre »).
      this.pose = new T.Group();
      this.mirror = new T.Group();
      this.inner = new T.Group();
      this.pose.add(this.mirror);
      this.mirror.add(this.inner);
      this.scene.add(this.pose);
      this.pose.visible = false;

      this.left = new Stack(this, -1);
      this.right = new Stack(this, 1);
      this.leftPivot = new T.Group();
      this.leftPivot.add(this.left.group);
      this.spine = new T.Mesh(this.boxGeo, this.coverMat);
      this.sheetLayer = new T.Group();
      this.inner.add(this.right.group, this.leftPivot, this.spine, this.sheetLayer);

      this.sheetPool = [];   // feuilles réutilisables (on n'en crée de nouvelles que si besoin)
      this.flights = [];     // feuilles actuellement en vol, ordonnées de la plus à gauche à la plus à droite
      this.source = null;
      this.N = 0;            // nombre de pages du livre
      this.W = 0.69;         // largeur d'une page (hauteur = 1)
      this.rtl = true;       // vrai = lecture de droite à gauche (manga)
      this.shift = false;    // décalage d'appariement des pages (pour les doubles pages coupées)
      this.L = 2;            // nombre de feuillets
      this.leafT = 0.001;    // épaisseur d'un feuillet
      this.leftCount = 1;
      this.rightCount = 1;
      this.hL = this.hR = CT;

      this.p = 0;            // 0 = fermé sur le bureau … 1 = ouvert pour la lecture
      this.pTarget = 0;
      this.state = 'empty';
      this.tilt = 14;        // angle de vue pendant la lecture (degrés par rapport à la verticale)
      this.tiltNow = 14;
      this.zoom = 1; this.zoomNow = 1;
      this.pan = { x: 0, z: 0 }; this.panNow = { x: 0, z: 0 };
      this.ptr = { x: 0, y: 0 }; this.sway = { x: 0, y: 0 };
      this.appear = 1;       // 0 → 1 : petite descente quand un livre est posé sur le bureau

      this.ray = new T.Raycaster();
      this.plane = new T.Plane(new T.Vector3(0, 1, 0), 0);
      this.v3 = new T.Vector3();
      this.raf = 0;
      this.last = 0;
      this.dirty = true;
      this.perf = { frames: 0, ms: 0, max: 0 };   // temps passé à calculer les images (auto-test)
      this.loop = this.loop.bind(this);
      this.applyOptions();
      this.resize();
    }

    /**
     * La pièce cuite (room.js) remplace le bureau dessiné par calcul : on ajoute ses objets à la
     * scène, on cache l'ancien plan de bureau et la tasse, et la caméra suit désormais les points de
     * vue de la pièce (accueil, lecture, étagère).
     */
    attachRoom(room) {
      this.room = room;
      this.scene.add(room.group, room.shelfGroup, room.note, room.catcher);
      this.desk.visible = false;
      this.mug.visible = false;
      this.readCam = new T.PerspectiveCamera();
      this.readCam.up.set(0, 0, -1);
      this.tmpQ = new T.Quaternion();
      this.tmpV = new T.Vector3();
      this.sun.position.copy(room.sunFrom).multiplyScalar(6);
      this.renderer.shadowMap.needsUpdate = true;
      this.invalidate();
    }

    /* ----- Options : tout ce que le panneau Réglages peut modifier ----- */
    setOptions(o) {
      for (const k of Object.keys(o)) {
        if (k === 'lamp') Object.assign(this.opt.lamp, o.lamp);
        else if (k in this.opt) this.opt[k] = o[k];
      }
      this.applyOptions();
    }
    /** Applique les options : matière du bureau, tasse, teinte du papier, couleur et ouverture de la lampe. */
    applyOptions() {
      const o = this.opt;
      this.renderer.shadowMap.needsUpdate = true;
      this.deskMat.map = deskTexture(o.desk);
      this.mug.visible = !!o.mug && !this.room;
      this.paperColor.setRGB(lerp(1, 0.96, o.paper), lerp(1, 0.86, o.paper), lerp(1, 0.68, o.paper)).convertSRGBToLinear();
      this.left.topMat.color.copy(this.paperColor);
      this.right.topMat.color.copy(this.paperColor);
      for (const s of this.sheetPool) { s.matA.color.copy(this.paperColor); s.matB.color.copy(this.paperColor); }
      const w = o.lamp.warmth;
      this.lamp.color.setRGB(1, lerp(0.92, 0.6, w), lerp(0.8, 0.26, w)).convertSRGBToLinear();
      this.lamp.angle = lerp(0.38, 0.8, o.lamp.radius);
      this.invalidate();
    }
    /** Position de la souris dans la fenêtre : sert au regard flottant et, la nuit, au mode torche. */
    setPointer(cx, cy) {
      const rect = this.rect;
      this.ptr.x = clamp(((cx - rect.left) / rect.width) * 2 - 1, -1, 1);
      this.ptr.y = clamp(-((cy - rect.top) / rect.height) * 2 + 1, -1, 1);
      if (this.opt.parallax || (this.opt.lamp.follow && this.opt.theme === 'night')) this.invalidate();
    }

    /* ----- Comptabilité des pages -----
       Page « logique » = position dans le livre relié (0 = couverture, 1 = verso de la couverture…).
       Page « source » = numéro de l'image dans le fichier PDF/CBZ. Les deux diffèrent quand
       « décaler l'appariement » est actif : une page blanche est insérée après la couverture. */
    /** Page source affichée à la position logique k (-1 = page blanche). */
    srcOf(k) {
      if (k < 0) return -1;
      let s = k;
      if (this.shift) s = k === 0 ? 0 : k === 1 ? -1 : k - 1;
      return s >= this.N ? -1 : s;
    }
    /** Inverse de srcOf : position logique d'une page source. */
    logicalOf(src) { return this.shift && src > 0 ? src + 1 : src; }
    /** Numéro de la double page (du « spread ») qui montre une page source donnée. */
    posFor(src) { return clamp(Math.ceil(this.logicalOf(src) / 2), 1, this.L - 1); }
    /** Épaisseur d'un bloc de count feuillets. */
    hOf(count) { return CT + Math.max(0, count - 1) * this.leafT; }
    /** Double page où l'on sera une fois toutes les feuilles en vol retombées. */
    targetPos() {
      let p = this.leftCount;
      for (const f of this.flights) if (f.target === 1) p += f.count;
      return p;
    }
    /** Résumé pour l'interface : position, pages gauche/droite, nombre total, sens de lecture. */
    info() {
      const pos = this.targetPos();
      return { pos, max: this.L - 1, left: this.srcOf(2 * pos - 1), right: this.srcOf(2 * pos), pageCount: this.N, rtl: this.rtl, shift: this.shift };
    }
    /** Page source « courante » (celle que l'on mémorise pour reprendre la lecture). */
    currentPage() {
      const i = this.info();
      return i.left >= 0 ? i.left : Math.max(0, i.right);
    }

    /** Reconstruit le livre (épaisseurs, miroir…) ouvert sur une page donnée. */
    rebuild(page) {
      this.landAll();
      const logical = this.N + (this.shift ? 1 : 0);
      this.L = Math.max(2, Math.floor(logical / 2) + 1);
      const block = clamp((this.L - 2) * 0.0009, 0.012, 0.13);
      this.leafT = block / Math.max(1, this.L - 2);
      const pos = this.posFor(page);
      this.leftCount = pos;
      this.rightCount = this.L - pos;
      this.hL = this.hOf(this.leftCount);
      this.hR = this.hOf(this.rightCount);
      this.mirror.scale.x = this.rtl ? -1 : 1;
      this.renderer.shadowMap.needsUpdate = true;
      for (const s of this.sheetPool) s.setFlip(this.rtl);
      this.refreshDemand();
      this.hooks.change(this.info());
      this.invalidate();
    }

    /** Pose un nouveau livre (fermé) sur le bureau. opts = { rtl, shift, page }. */
    async setBook(source, opts) {
      this.clearBook();
      const aspect = await source.aspect();
      this.source = source;
      this.N = source.pageCount;
      this.W = aspect * H;
      this.rtl = !!opts.rtl;
      this.shift = !!opts.shift;
      this.tex.setSource(source, aspect);
      this.coverMat.color.set(0x1f3a2e).convertSRGBToLinear();
      this.rebuild(opts.page || 0);
      this.p = this.pTarget = 0;
      this.zoom = this.zoomNow = 1;
      this.pan.x = this.pan.z = this.panNow.x = this.panNow.z = 0;
      this.appear = 0;
      this.pose.visible = true;
      this.setState('closed');
      this.invalidate();
    }

    /** Retire le livre du bureau et libère ses images. */
    clearBook() {
      this.landAll();
      this.pose.visible = false;
      this.renderer.shadowMap.needsUpdate = true;
      this.tex.clear();
      this.tex.source = null;
      if (this.source) this.source.destroy();
      this.source = null;
      this.p = this.pTarget = 0;
      this.state = 'empty';
      this.invalidate();
    }

    // Changer le sens de lecture ou l'appariement reconstruit le livre en gardant la page courante.
    setDirection(rtl) { if (this.source && rtl !== this.rtl) { const pg = this.currentPage(); this.rtl = rtl; this.rebuild(pg); } }
    setShift(shift) { if (this.source && shift !== this.shift) { const pg = this.currentPage(); this.shift = shift; this.rebuild(pg); } }

    adoptCover(entry) {
      // Teinte les plats du livre avec la couleur moyenne (assombrie) de l'image de couverture.
      const a = entry.avg;
      if (!a) return;
      const col = new T.Color(a[0], a[1], a[2]);
      const hsl = {};
      col.getHSL(hsl);
      if (hsl.s > 0.1) this.coverMat.color.setHSL(hsl.h, Math.min(0.5, hsl.s * 1.1), 0.2).convertSRGBToLinear();
      this.hooks.cover(entry);
    }

    /** Dit au cache quelles pages sont visibles (à charger d'abord) et lesquelles viendront ensuite. */
    refreshDemand() {
      if (!this.source) return;
      const vis = [this.srcOf(2 * this.leftCount - 1), this.srcOf(2 * (this.L - this.rightCount)), 0];
      for (const f of this.flights) vis.push(f.front, f.back);
      const pos = this.targetPos();
      const near = [];
      for (const d of [1, -1, 2]) {
        const q = pos + d;
        if (q >= 1 && q <= this.L - 1) near.push(this.srcOf(2 * q - 1), this.srcOf(2 * q));
      }
      this.tex.demand(vis, near);
    }

    /* ----- Ouvrir / fermer le livre ----- */
    setState(s) { if (s !== this.state) { this.state = s; this.hooks.state(s); } }
    open() {
      if (!this.source || this.pTarget === 1) return;
      this.pTarget = 1;
      this.setState('opening');
      this.hooks.turn('open');
      this.invalidate();
    }
    close() {
      if (!this.source || this.pTarget === 0) return;
      this.landAll();
      this.zoom = 1; this.pan.x = this.pan.z = 0;
      this.tex.setDetail(false);
      this.pTarget = 0;
      this.setState('closing');
      this.hooks.turn('close');
      this.invalidate();
    }

    /* ----- Tourner les pages ----- */
    /** Prend une feuille libre dans la réserve (ou en crée une). */
    takeSheet() {
      let s = this.sheetPool.find((x) => !x.group.visible);
      if (!s && this.sheetPool.length >= F.phys.max) { this.landAll(); s = this.sheetPool.find((x) => !x.group.visible); }
      if (!s) {
        s = new Sheet(this, this.sheetPool.length);
        s.setFlip(this.rtl);
        s.matA.color.copy(this.paperColor);
        s.matB.color.copy(this.paperColor);
        this.sheetPool.push(s);
        this.sheetLayer.add(s.group);
      }
      s.group.visible = true;
      return s;
    }
    /** Forme actuelle des deux blocs (la surface sur laquelle une feuille peut se poser). */
    env() {
      const hL = this.hL, hR = this.hR, W = this.W;
      const g = Math.max(CT, 0.55 * Math.min(hL, hR));
      return { hL, hR, g, rL: 0.035 * W + 0.9 * (hL - Math.min(g, hL)), rR: 0.035 * W + 0.9 * (hR - Math.min(g, hR)) };
    }
    /**
     * Détache n feuillets d'un bloc et les met en vol sous forme d'une feuille.
     * dir = +1 : on avance (la feuille part de la droite) ; -1 : on recule (elle part de la gauche).
     */
    launch(dir, n) {
      if (this.flights.length >= 6) this.landAll();
      const f = { count: n, dir, hand: null, byHand: false, age: 0, sheet: this.takeSheet() };
      if (dir > 0) {
        const first = this.L - this.rightCount;
        f.front = this.srcOf(2 * first);
        f.back = this.srcOf(2 * (first + n - 1) + 1);
        f.target = 1;
        this.rightCount -= n;
        this.flights.push(f);
      } else {
        const lastLeaf = this.leftCount - 1;
        f.front = this.srcOf(2 * (lastLeaf - n + 1));
        f.back = this.srcOf(2 * lastLeaf + 1);
        f.target = 0;
        this.leftCount -= n;
        this.flights.unshift(f);
      }
      // Les épaisseurs sont mises à jour d'abord : la feuille démarre exactement là où était son feuillet.
      this.hL = this.hOf(this.leftCount + (dir < 0 ? n : 0));
      this.hR = this.hOf(this.rightCount + (dir > 0 ? n : 0));
      f.sheet.reset(this.W, this.env(), dir > 0 ? 0 : 1);
      this.changed();
      return f;
    }
    /** Une main invisible prend le bord extérieur à la hauteur zn (-1 = en haut … 1 = en bas), le passe par-dessus le dos, puis lâche. */
    lead(f, zn) {
      const j = Math.round(((clamp(zn, -0.92, 0.92) + 1) / 2) * NZ);
      f.sheet.pinch(NS, j, 2);
      f.hand = { t: 0, D: 0.62 / this.opt.speed };
    }
    /**
     * Feuille en vol qui retombe du côté `dir` (vers la droite pour dir = +1) et que l'on n'est pas en
     * train de tenir. C'est elle qu'il faut reprendre pour tourner dans ce sens : elle est AU-DESSUS du
     * bloc. Détacher le feuillet suivant, dessous, l'obligeait à traverser celle-ci : la nouvelle feuille,
     * tirée vers le haut par la main mais retenue sous l'autre, s'écrasait en lambeaux.
     */
    falling(dir) {
      const fl = this.flights;
      const f = dir > 0 ? fl[fl.length - 1] : fl[0];
      return f && f !== this.dragging && f.target === (dir > 0 ? 0 : 1) ? f : null;
    }
    /** Reprend une feuille déjà en vol et la fait passer de l'autre côté, la main partant de là où est le bord. */
    relead(f, dir, zn) {
      const j = Math.round(((clamp(zn, -0.92, 0.92) + 1) / 2) * NZ);
      const p = f.sheet.pos.array, o = (NS * (NZ + 1) + j) * 3;
      const yr = Math.min(this.env().g, this.hL, this.hR);
      const ang = clamp(Math.atan2(p[o + 1] - yr, p[o]), 0, PI);
      // Avancement de la main (0 … 1) qui correspond à cet angle : e(t) = 1,3 t − 0,3 t³ est croissante.
      const e = clamp((dir > 0 ? ang : PI - ang) / (0.76 * PI), 0, 1);
      let lo = 0, hi = 1;
      for (let it = 0; it < 20; it++) { const m = (lo + hi) / 2; if (1.3 * m - 0.3 * m * m * m < e) lo = m; else hi = m; }
      f.sheet.pinch(NS, j, 2);
      f.dir = dir;
      f.target = dir > 0 ? 1 : 0;
      f.age = 0;
      f.done = false;
      f.hand = { t: lo, D: 0.62 / this.opt.speed };
      this.changed();
    }
    /** La feuille est retombée : elle redevient un feuillet du bloc où elle a atterri. */
    land(f) {
      if (f.target === 1) this.leftCount += f.count; else this.rightCount += f.count;
      f.sheet.group.visible = false;
    }
    /** Fait atterrir immédiatement toutes les feuilles en vol (avant un saut de page, une fermeture…). */
    landAll() {
      for (const f of this.flights) { f.target = f.sheet.meanX < 0 || (f.hand && f.dir > 0) ? 1 : 0; if (f.hand && f.dir < 0) f.target = 0; this.land(f); }
      this.flights.length = 0;
      this.dragging = null;
    }
    changed() {
      this.refreshDemand();
      this.hooks.change(this.info());
      this.invalidate();
    }
    canTurn() { return this.state === 'open'; }

    cornerFor(twist) {
      // Où le bord de la page est saisi : à la hauteur du clic, ou par défaut un peu sous le milieu.
      const zn = twist === undefined ? 0.5 : clamp(twist / 0.3, -1, 1);
      return zn * clamp(this.opt.twist, 0, 2) * 0.5 + (twist === undefined ? 0 : zn * 0.4);
    }
    /** Page suivante (ou fermer le livre à la dernière page). */
    next(twist) {
      if (!this.canTurn()) return;
      const back = this.falling(1);
      if (back) { this.relead(back, 1, this.cornerFor(twist)); this.hooks.turn('page'); }
      else if (this.rightCount > 1) { this.lead(this.launch(1, 1), this.cornerFor(twist)); this.hooks.turn('page'); }
      else if (!this.flights.length) this.close();
    }
    /** Page précédente (ou fermer le livre à la première page). */
    prev(twist) {
      if (!this.canTurn()) return;
      const back = this.falling(-1);
      if (back) { this.relead(back, -1, this.cornerFor(twist)); this.hooks.turn('page'); }
      else if (this.leftCount > 1) { this.lead(this.launch(-1, 1), this.cornerFor(twist)); this.hooks.turn('page'); }
      else if (!this.flights.length) this.close();
    }
    /** Saute directement à une double page : tous les feuillets intermédiaires partent en une seule liasse. */
    goTo(pos) {
      if (!this.canTurn()) return;
      pos = clamp(Math.round(pos), 1, this.L - 1);
      if (pos === this.targetPos()) return;
      this.landAll();
      const d = pos - this.leftCount;
      if (d) this.lead(this.launch(d > 0 ? 1 : -1, Math.abs(d)), this.cornerFor(undefined));
      this.hooks.turn('page');
    }

    /* ----- Prendre une page à la main : la feuille est pincée exactement là où se trouve la souris ----- */
    /** Début du geste. (x, z) = point du livre sous la souris. Renvoie faux s'il n'y a rien à tourner. */
    grab(x, z) {
      if (!this.canTurn()) return false;
      const dir = x > 0 ? 1 : -1;
      // Une feuille qui retombe de ce côté est au-dessus : c'est elle que la main attrape. Sinon on
      // détache le feuillet du dessus ; les feuilles encore en vol continuent leur chemin (elles ne
      // disparaissent plus d'un coup comme avant).
      let f = this.falling(dir);
      if (f) {
        f.hand = null;
        f.dir = dir;
        f.count = f.count || 1;
        f.age = 0;
        f.done = false;
      } else {
        if (dir > 0 ? this.rightCount <= 1 : this.leftCount <= 1) return false;
        f = this.launch(dir, 1);
      }
      const i = clamp(Math.round((Math.abs(x) / this.W) * NS), Math.round(NS * 0.3), NS);
      const j = clamp(Math.round((z / H + 0.5) * NZ), 0, NZ);
      f.sheet.pinch(i, j);
      f.byHand = true;
      f.reach = (i / NS) * this.W;
      this.dragging = f;
      return true;
    }
    /**
     * Pendant le geste. Le point pincé ne peut se trouver que sur un arc de cercle autour du dos
     * (le papier ne s'étire pas). On cherche où le rayon partant de l'œil et passant par la souris
     * croise cet arc : c'est là qu'on emmène la feuille. Résultat : la page suit la souris de façon
     * naturelle, même vue en perspective.
     */
    dragAt(cx, cy) {
      const f = this.dragging;
      if (!f) return;
      const rect = this.rect;
      this.ray.setFromCamera({ x: ((cx - rect.left) / rect.width) * 2 - 1, y: -((cy - rect.top) / rect.height) * 2 + 1 }, this.camera);
      const o = this.inner.worldToLocal(this.ray.ray.origin.clone());
      const e = this.inner.worldToLocal(this.ray.ray.origin.clone().add(this.ray.ray.direction));
      const dx = e.x - o.x, dy = e.y - o.y;
      const env = this.env();
      const yr = env.g, R = f.reach;
      const oy = o.y - yr;
      const a = dx * dx + dy * dy, b = 2 * (o.x * dx + oy * dy), c = o.x * o.x + oy * oy - R * R;
      const disc = b * b - 4 * a * c;
      let t = disc >= 0 ? (-b - Math.sqrt(disc)) / (2 * a) : -b / (2 * a);
      let x = o.x + dx * t, y = oy + dy * t;
      const d = Math.hypot(x, y) || 1;
      x = (x / d) * R; y = Math.max(0, (y / d) * R);   // sur l'arc, jamais sous le livre
      f.sheet.carry(x, Math.max(yr + y, Sheet.floor(x, env) + 0.004));
      const side = x < 0 ? 1 : 0;
      if (side !== f.target) { f.target = side; this.changed(); }
      this.invalidate();
    }
    /** Fin du geste : on lâche, et la physique décide de quel côté la feuille retombe. */
    release() {
      const f = this.dragging;
      if (!f) return;
      this.dragging = null;
      f.byHand = false;
      f.sheet.letGo();
      f.age = 0;
      this.hooks.turn('page');
      this.invalidate();
    }

    /* ----- Caméra : angle de vue, zoom vers le pointeur, déplacement quand on est zoomé ----- */
    setTilt(deg) { this.tilt = clamp(deg, 0, 50); this.invalidate(); }
    zoomBy(factor, cx, cy) {
      if (this.state !== 'open') return;
      const before = this.zoom;
      const z = clamp(before * factor, 1, 5);
      if (z === before) return;
      const hit = this.worldAt(cx, cy);
      if (hit) {
        const k = before / z;
        this.pan.x = hit.x - (hit.x - this.pan.x) * k;
        this.pan.z = hit.z - (hit.z - this.pan.z) * k;
      }
      this.zoom = z;
      this.clampPan();
      this.tex.setDetail(z > 1.3);   // de près : pages visibles en haute définition
      this.invalidate();
    }
    resetZoom() { this.zoom = 1; this.clampPan(); this.tex.setDetail(false); this.invalidate(); }
    panBy(dx, dy) {
      const wpp = (2 * this.dist * Math.tan((this.camera.fov * PI) / 360)) / this.canvas.clientHeight;
      this.pan.x -= dx * wpp;
      this.pan.z -= (dy * wpp) / Math.max(0.5, Math.cos((this.tiltNow * PI) / 180));
      this.clampPan();
      this.panNow.x = this.pan.x; this.panNow.z = this.pan.z;
      this.invalidate();
    }
    /** Empêche de déplacer la vue hors du livre. */
    clampPan() {
      const k = 1 - 1 / this.zoom;
      const mx = (this.W + OV) * k * 1.05, mz = (H / 2 + OV) * k * 1.05;
      this.pan.x = clamp(this.pan.x, -mx, mx);
      this.pan.z = clamp(this.pan.z, -mz, mz);
    }

    /* ----- Repérage : quel point du monde est sous la souris ----- */
    /** Point du plan horizontal (à la hauteur y) situé sous les coordonnées écran (cx, cy). */
    worldAt(cx, cy, y) {
      const rect = this.rect;
      return this.worldAtNdc(((cx - rect.left) / rect.width) * 2 - 1, -((cy - rect.top) / rect.height) * 2 + 1, y);
    }
    worldAtNdc(nx, ny, y) {
      this.ray.setFromCamera({ x: nx, y: ny }, this.camera);
      this.plane.constant = -(y === undefined ? this.planeY() : y);
      return this.ray.ray.intersectPlane(this.plane, this.v3) ? this.v3.clone() : null;
    }
    /** Hauteur du plan de lecture (le dessus du livre, ouvert ou fermé). */
    planeY() { return this.p > 0.5 ? (this.hL + this.hR) / 2 : this.hL + this.hR + this.pose.position.y; }
    /** Où est la souris sur le livre, en coordonnées « livre » (x > 0 : le côté d'où viennent les pages suivantes). */
    hit(cx, cy) {
      const w = this.worldAt(cx, cy);
      if (!w || !this.source) return { inside: false, x: 0, z: 0 };
      const l = this.inner.worldToLocal(w);
      const inX = this.p > 0.5 ? Math.abs(l.x) <= this.W + OV : l.x >= -CT && l.x <= this.W + OV;
      return { inside: inX && Math.abs(l.z) <= H / 2 + OV, x: l.x, z: l.z };
    }

    /* ----- Image ----- */
    /** À appeler quand la fenêtre change de taille. */
    resize() {
      this.rect = this.canvas.getBoundingClientRect();
      const w = this.canvas.clientWidth || 1, h = this.canvas.clientHeight || 1;
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      this.renderer.setSize(w, h, false);
      this.camera.aspect = this.fitCam.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.fitCam.updateProjectionMatrix();
      this.invalidate();
    }
    /** Demande une nouvelle image (la boucle d'animation se relance si elle était arrêtée). */
    invalidate() {
      this.dirty = true;
      if (!this.raf) { this.last = 0; this.raf = requestAnimationFrame(this.loop); }
    }

    /** Plus petite distance de caméra à laquelle un rectangle posé sur le bureau tient dans l'écran (recherche par dichotomie). */
    fitDist(halfW, halfD, tiltDeg, mx, my) {
      // Le résultat ne dépend que de ces valeurs : on le garde (la recherche coûtait 2 × 18 projections par image).
      const key = halfW + ',' + halfD + ',' + tiltDeg + ',' + mx + ',' + my + ',' + this.fitCam.aspect;
      const cache = this.fitCache || (this.fitCache = new Map());
      let d = cache.get(key);
      if (d === undefined) {
        d = this.fitDistSearch(halfW, halfD, tiltDeg, mx, my);
        if (cache.size > 96) cache.clear();
        cache.set(key, d);
      }
      return d;
    }
    fitDistSearch(halfW, halfD, tiltDeg, mx, my) {
      const c = this.fitCam, t = (tiltDeg * PI) / 180;
      let lo = 0.4, hi = 40;
      for (let it = 0; it < 18; it++) {
        const d = (lo + hi) / 2;
        c.position.set(0, d * Math.cos(t), d * Math.sin(t));
        c.up.set(0, 0, -1);
        c.lookAt(0, 0, 0);
        c.updateMatrixWorld();
        let ok = true;
        for (let q = 0; q < 4 && ok; q++) {
          this.v3.set(q & 1 ? halfW : -halfW, 0, q & 2 ? halfD : -halfD).project(c);
          if (Math.abs(this.v3.x) > mx || Math.abs(this.v3.y) > my) ok = false;
        }
        if (ok) hi = d; else lo = d;
      }
      return hi;
    }

    /**
     * BOUCLE D'ANIMATION — une image. Dans l'ordre :
     *   1. ouverture / fermeture du livre      2. épaisseur des blocs
     *   3. pose du livre et forme des blocs    4. simulation des feuilles en vol
     *   5. caméra                              6. lumière (jour → nuit, veilleuse)
     * Si rien ne bouge plus, la boucle s'arrête d'elle-même (busy = faux).
     */
    loop(now) {
      const t0 = performance.now();
      this.raf = 0;
      const dt = this.last ? Math.min(0.034, (now - this.last) / 1000) : 0.016;
      this.last = now;
      this.clock += dt;
      let busy = this.dirty;
      this.dirty = false;
      const W = this.W, o_ = this.opt;
      const near = (a, c, e) => Math.abs(a - c) < e;
      // Quelque chose bouge-t-il dans la lumière ? (livre qui s'ouvre, feuilles en vol, épaisseurs, lampe)
      let moved = this.p !== this.pTarget || this.appear < 1 || this.flights.length > 0;

      // 1. Progression de l'ouverture / fermeture (sa durée suit le réglage de vitesse).
      if (this.p !== this.pTarget) {
        const dir = this.pTarget > this.p ? 1 : -1;
        this.p = clamp(this.p + (dir * dt) / (1.5 / Math.pow(o_.speed, 0.6)), 0, 1);
        if (this.p === this.pTarget) this.setState(this.p === 1 ? 'open' : 'closed');
        busy = true;
      }
      if (this.appear < 1) { this.appear = Math.min(1, this.appear + dt / 0.8); busy = true; }

      const fl = this.flights;
      if (fl.length) busy = true;
      if (this.room && this.room.update(dt)) busy = true;

      // 2. Les épaisseurs des blocs rejoignent en douceur leur nombre de feuillets.
      const tL = this.hOf(this.leftCount), tR = this.hOf(this.rightCount);
      if (Math.abs(tL - this.hL) > 1e-5 || Math.abs(tR - this.hR) > 1e-5) {
        this.hL = damp(this.hL, tL, 8, dt);
        this.hR = damp(this.hR, tR, 8, dt);
        busy = true;
        moved = true;
      } else { this.hL = tL; this.hR = tR; }

      // 3. Pose du livre : il se soulève, pivote face à nous et s'ouvre comme une couverture.
      const p = this.p;
      const b = easeIO(clamp((p - 0.3) / 0.7, 0, 1));          // progression de la caméra
      const bp = easeIO(clamp(p / 0.6, 0, 1));                 // le livre se redresse sur le bureau
      const fold = PI * (1 - easeIO(clamp((p - 0.04) / 0.8, 0, 1)));   // angle de la couverture avant
      const o = 1 - fold / PI;
      const drop = 1 - Math.pow(1 - this.appear, 3);
      this.pose.position.set(0, 0.16 * Math.sin(PI * p) + (1 - drop) * 0.45, 0);
      this.pose.rotation.y = lerp(-0.26, 0, bp) - (1 - drop) * 0.22;
      this.inner.position.x = (-W / 2) * (1 - smooth(0, 1, o));

      const hL = this.hL, hR = this.hR, total = hL + hR;
      const env = this.env();
      const g = env.g;
      this.left.update(W, hL, g, env.rL, o, this.rtl);
      this.right.update(W, hR, g, env.rR, o, this.rtl);
      this.leftPivot.position.y = total / 2;
      this.leftPivot.rotation.z = -fold;
      this.left.group.position.y = -total / 2;
      this.spine.scale.set(CT, lerp(total, total * 0.98, o), H + 2 * OV - 0.002);
      this.spine.rotation.z = (o * PI) / 2;
      this.spine.position.set(lerp(-CT / 2, 0, o), lerp(total / 2, CT / 2, o), 0);

      // 4. Les feuilles en vol.
      const stiff = clamp(1 - (o_.curl - 0.5) / 1.6, 0, 1);
      const sdt = dt * clamp(o_.speed, 0.4, 1.6);
      const yr = Math.min(env.g, hL, hR);
      for (let i = 0; i < fl.length; i++) {
        const f = fl[i], sh = f.sheet;
        const lift = EPS * (2 + (fl.length - i));
        if (f.hand) {
          // La main invisible fait passer le bord par-dessus le dos, puis ouvre les doigts.
          const hd = f.hand;
          hd.t = Math.min(1, hd.t + dt / hd.D);
          const e = 1.3 * hd.t - 0.3 * hd.t * hd.t * hd.t;
          const ang = f.dir > 0 ? 0.76 * PI * e : PI - 0.76 * PI * e;
          sh.carry(W * Math.cos(ang), yr + lift + W * Math.sin(ang) * 0.97);
          if (hd.t >= 1) { f.hand = null; sh.letGo(); f.age = 0; }
        }
        f.age += dt;
        // Une feuille libre est poussée du côté où elle penche déjà : elle ne peut pas rester en équilibre.
        const push = sh.held >= 0 ? 0 : (sh.meanX < 0 ? -1 : 1) * 3.5;
        sh.step(sdt, W, env, stiff, push, lift);
        if (i > 0) sh.stayBehind(fl[i - 1].sheet, yr);
        if (sh.held < 0) {
          const side = sh.meanX < 0 ? 1 : 0;
          if (side !== f.target) { f.target = side; this.changed(); }
          f.done = sh.still > 0.05 || f.age > 2.6 / o_.speed;
        } else f.done = false;
        sh.matA.map = this.tex.get(f.front);
        sh.matB.map = this.tex.get(f.back);
      }
      let landed = false;
      while (fl.length && fl[0].done && fl[0].target === 1) { this.land(fl.shift()); landed = true; }
      while (fl.length && fl[fl.length - 1].done && fl[fl.length - 1].target === 0) { this.land(fl.pop()); landed = true; }
      if (landed) { this.changed(); busy = true; }
      this.left.topMat.map = this.tex.get(this.srcOf(2 * this.leftCount - 1));
      this.right.topMat.map = this.tex.get(this.srcOf(2 * (this.L - this.rightCount)));
      this.left.coverMat.map = this.tex.get(0);

      // 5. L'œil : zoom, déplacement, angle et léger flottement suivent leurs consignes en douceur.
      if (!near(this.zoomNow, this.zoom, 1e-3) || !near(this.panNow.x, this.pan.x, 1e-4) || !near(this.panNow.z, this.pan.z, 1e-4) || !near(this.tiltNow, this.tilt, 1e-2)) busy = true;
      this.zoomNow = damp(this.zoomNow, this.zoom, 11, dt);
      this.panNow.x = damp(this.panNow.x, this.pan.x, 11, dt);
      this.panNow.z = damp(this.panNow.z, this.pan.z, 11, dt);
      this.tiltNow = damp(this.tiltNow, this.tilt, 9, dt);
      const sx = o_.parallax ? this.ptr.x : 0, sy = o_.parallax ? this.ptr.y : 0;
      if (!near(this.sway.x, sx, 2e-3) || !near(this.sway.y, sy, 2e-3)) busy = true;
      this.sway.x = damp(this.sway.x, sx, 2.6, dt);
      this.sway.y = damp(this.sway.y, sy, 2.6, dt);
      const dRead = this.fitDist(W + OV, H / 2 + OV, this.tiltNow, 0.95, 0.9) / this.zoomNow;
      const dClosed = this.fitDist((W + OV) / 2, H / 2 + OV, 40, 0.5, 0.42);
      const tilt = (lerp(40, this.tiltNow, b) * PI) / 180;
      this.dist = lerp(dClosed, dRead, b);
      const drift = lerp(0.16, 0.05, b) / this.zoomNow;
      const tx = this.panNow.x * b, ty = lerp(total / 2, (hL + hR) / 2, b), tz = this.panNow.z * b;
      if (!this.room) {
        this.camera.position.set(tx + this.sway.x * drift, ty + this.dist * Math.cos(tilt), tz + this.dist * Math.sin(tilt) - this.sway.y * drift * 0.7);
        this.camera.lookAt(tx + this.sway.x * drift * 0.25, ty, tz - this.sway.y * drift * 0.18);
      } else {
        // Dans la pièce : le point de vue « accueil » vient de Blender ; la lecture garde son cadrage
        // calculé ; on passe de l'un à l'autre en interpolant position, orientation et champ de vision.
        const R = this.room, rc = this.readCam;
        const tr = (this.tiltNow * PI) / 180, dr = 0.05 / this.zoomNow;
        const rx = this.panNow.x, ry = (hL + hR) / 2, rz = this.panNow.z;
        this.dist = dRead;
        rc.position.set(rx + this.sway.x * dr, ry + dRead * Math.cos(tr), rz + dRead * Math.sin(tr) - this.sway.y * dr * 0.7);
        rc.lookAt(rx + this.sway.x * dr * 0.25, ry, rz - this.sway.y * dr * 0.18);
        const home = R.views.home;
        const hs = 0.09;   // le regard flotte un peu avec la souris sur le bureau
        const cam = this.camera;
        cam.position.set(home.pos.x + this.sway.x * hs, home.pos.y + this.sway.y * hs * 0.4, home.pos.z).lerp(rc.position, b);
        cam.quaternion.copy(home.quat).slerp(rc.quaternion, b);
        let fov = lerp(R.fitFov(home.fov, cam.aspect), 26, b);
        const v = R.viewEase;
        if (v > 0) {
          // Vers l'étagère : la caméra se redresse et recule, en passant un peu plus haut (un arc).
          const sp = R.shelfPose();
          cam.position.lerp(sp.pos, v);
          cam.position.y += Math.sin(PI * v) * 0.9;
          cam.quaternion.slerp(sp.quat, v);
          fov = lerp(fov, R.fitFov(sp.fov, cam.aspect, 1.3), v);
        }
        if (Math.abs(cam.fov - fov) > 1e-4) { cam.fov = fov; cam.updateProjectionMatrix(); }
        // La carte posée sur le bureau disparaît dès que le livre s'ouvre.
        R.note.visible = !!R.noteWanted && p < 0.02 && this.state !== 'empty' && !!this.source;
      }

      // 6. La lumière : le jour s'efface au profit d'une seule lampe chaude.
      const nTarget = o_.theme === 'night' ? 1 : 0;
      if (!near(this.night, nTarget, 2e-3)) { this.night = damp(this.night, nTarget, 3.2, dt); busy = true; } else this.night = nTarget;
      const n = this.night;
      if (this.room) {
        // Lumière accordée à la pièce cuite : fin d'après-midi chaude le jour, presque rien la nuit.
        this.amb.color.setRGB(1, lerp(0.9, 0.8, n), lerp(0.78, 0.62, n));
        this.amb.intensity = lerp(0.6, 0.07, n);
        this.sun.color.setRGB(1, 0.8, 0.6);
        this.sun.intensity = 0.5 * (1 - n);
        this.room.catcher.material.opacity = lerp(0.42, 0.6, n);
      } else {
        this.amb.color.setRGB(1, lerp(1, 0.86, n), lerp(1, 0.7, n));
        this.amb.intensity = lerp(0.68, 0.1, n);
        this.sun.intensity = 0.365 * (1 - n);
      }
      if (this.sun.castShadow !== n < 0.985 || this.lamp.castShadow !== n > 0.015) moved = true;
      this.sun.castShadow = n < 0.985;
      let power = o_.lamp.power * 0.98 * n;
      if (n > 0 && o_.lamp.flicker) {
        const t = this.clock;
        power *= 1 + 0.035 * Math.sin(t * 11.3) + 0.026 * Math.sin(t * 23.7 + 1.3) + 0.022 * Math.sin(t * 5.1 + 0.4);
        busy = true;
      }
      this.lamp.intensity = power;
      this.lamp.castShadow = n > 0.015;
      if (n > 0) {
        let ax = tx, az = tz;
        if (o_.lamp.follow) {   // mode torche : la lampe vise le point du bureau sous la souris
          this.camera.updateMatrixWorld();
          const hit = this.worldAtNdc(this.ptr.x, this.ptr.y, 0);
          if (hit) { ax = clamp(hit.x, -2.4, 2.4); az = clamp(hit.z, -1.8, 1.8); }
        }
        if (!near(this.lampAim.x, ax, 2e-3) || !near(this.lampAim.z, az, 2e-3)) { busy = true; moved = true; }
        this.lampAim.x = damp(this.lampAim.x, ax, o_.lamp.follow ? 7 : 3, dt);
        this.lampAim.z = damp(this.lampAim.z, az, o_.lamp.follow ? 7 : 3, dt);
        this.lamp.target.position.set(this.lampAim.x, 0, this.lampAim.z);
        if (this.room && this.room.lampHead) this.lamp.position.copy(this.room.lampHead);   // la vraie lampe du bureau
        else this.lamp.position.set(this.lampAim.x - 0.95, 2.9, this.lampAim.z - 0.5);
      }

      if (moved) this.renderer.shadowMap.needsUpdate = true;
      this.renderer.render(this.scene, this.camera);
      const pf = this.perf, spent = performance.now() - t0;
      pf.frames++; pf.ms += spent; if (spent > pf.max) pf.max = spent;
      if (busy) this.raf = requestAnimationFrame(this.loop);
    }
  }

  F.Book3D = Book3D;
  F.bookDefaults = DEFAULTS;
})();
