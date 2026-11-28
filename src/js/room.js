/* ============================================================================================
   Immersive Reader — room.js : LA PIÈCE EN 3D
   ============================================================================================

   La pièce (bureau, étagère murale, fenêtre, lampe, tasse, carnet, plantes…) est construite et
   ÉCLAIRÉE dans Blender (art/room.py) : la lumière y est calculée une fois pour toutes (« cuite »)
   et enregistrée dans des textures. Ici, on ne fait que l'afficher — un rendu de qualité photo qui
   ne coûte presque rien à la carte graphique. Deux jeux de textures : le jour (soleil couchant par
   la fenêtre) et la nuit (la lampe de bureau seule) ; on passe de l'un à l'autre en fondu.

   Ce qui bouge est éclairé en direct par three.js : le livre posé sur le bureau (book3d.js), la
   carte « Reprendre la lecture » posée à côté, et les livres de la bibliothèque rangés sur l'étagère.

   Deux points de vue, exportés de Blender avec la pièce :
     cam_home  : penché sur le bureau (l'accueil) ;
     cam_shelf : debout face à l'étagère (la bibliothèque « pièce »).
   book3d.js passe de l'un à l'autre, et vers la lecture, en interpolant la caméra.

   Fichiers (src/room/, produits par `blender -b -P art/room.py -- bake src/room`) :
     room.glb (géométrie, repères, caméras), <groupe>_day.jpg / <groupe>_night.jpg, room.json.
   ============================================================================================ */
(function () {
  'use strict';
  const F = (window.Reader = window.Reader || {});
  const T = window.THREE;
  const S = 5;                 // 1 mètre de la pièce = 5 unités (la hauteur d'une page vaut 1)
  const PI = Math.PI;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const damp = (cur, target, rate, dt) => target + (cur - target) * Math.exp(-rate * dt);

  /* ------------------------------------------------------------------------------------------
     Lecteur de fichiers GLB (glTF binaire) réduit à ce que produit art/bake.py : des maillages
     (positions, coordonnées de texture, indices), des nœuds (repères, caméras) et leurs « extras ».
     ------------------------------------------------------------------------------------------ */
  async function loadGLB(url) {
    const buf = await (await fetch(url)).arrayBuffer();
    const dv = new DataView(buf);
    if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('room.glb: not a GLB file');
    let off = 12, json = null, bin = null;
    while (off + 8 <= buf.byteLength) {
      const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
      if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, off + 8, len)));
      else if (type === 0x004e4942) bin = buf.slice(off + 8, off + 8 + len);
      off += 8 + len;
    }
    const TYPES = { 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
    const SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
    const read = (i) => {
      const a = json.accessors[i], v = json.bufferViews[a.bufferView];
      const C = TYPES[a.componentType];
      return new C(bin, (v.byteOffset || 0) + (a.byteOffset || 0), a.count * SIZE[a.type]);
    };
    const out = { meshes: [], nodes: {} };
    for (const n of json.nodes) {
      const node = {
        name: n.name || '',
        pos: new T.Vector3().fromArray(n.translation || [0, 0, 0]),
        quat: new T.Quaternion().fromArray(n.rotation || [0, 0, 0, 1]),
        scale: new T.Vector3().fromArray(n.scale || [1, 1, 1]),
        extras: n.extras || {},
        camera: n.camera !== undefined ? json.cameras[n.camera].perspective : null,
      };
      out.nodes[node.name] = node;
      if (n.mesh !== undefined) {
        const prim = json.meshes[n.mesh].primitives[0];
        const g = new T.BufferGeometry();
        g.setAttribute('position', new T.BufferAttribute(read(prim.attributes.POSITION), 3));
        if (prim.attributes.TEXCOORD_0 !== undefined) g.setAttribute('uv', new T.BufferAttribute(read(prim.attributes.TEXCOORD_0), 2));
        if (prim.indices !== undefined) g.setIndex(new T.BufferAttribute(read(prim.indices), 1));
        out.meshes.push({ node, geometry: g });
      }
    }
    return out;
  }

  /** Charge une image en texture « brute » : les couleurs cuites sont déjà prêtes pour l'écran. */
  function loadTexture(url, renderer, aniso) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => {
        const t = new T.Texture(img);
        t.flipY = false;                       // convention glTF : l'origine des UV est en haut à gauche
        t.anisotropy = Math.min(aniso || 4, renderer.capabilities.getMaxAnisotropy());
        t.needsUpdate = true;
        // L'image a été envoyée à la carte graphique : la copie en mémoire n'est plus utile.
        t.onUpdate = () => { t.image = { width: img.width, height: img.height }; };
        resolve(t);
      };
      img.onerror = () => reject(new Error('texture ' + url));
      img.src = url;
    });
  }

  /* Matière des surfaces cuites : la couleur vient directement de la texture du jour ou de la nuit
     (mélangées selon uNight). Aucun calcul d'éclairage. */
  const BAKED_VS = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }';
  const BAKED_FS = [
    'uniform sampler2D dayMap; uniform sampler2D nightMap; uniform float uNight; uniform float uHasNight;',
    '#ifdef MASKED',
    'uniform sampler2D maskMap;',
    '#endif',
    'varying vec2 vUv;',
    'void main() {',
    '#ifdef MASKED',
    '  if (texture2D(maskMap, vUv).r < 0.5) discard;   // feuilles découpées',
    '#endif',
    '  vec3 d = texture2D(dayMap, vUv).rgb;',
    '  vec3 n = uHasNight > 0.5 ? texture2D(nightMap, vUv).rgb : d * vec3(0.16, 0.13, 0.12);',
    '  gl_FragColor = vec4(mix(d, n, uNight), 1.0);',
    '}',
  ].join('\n');

  /* ------------------------------------------------------------------------------------------
     Les livres de la bibliothèque sur l'étagère
     ------------------------------------------------------------------------------------------ */
  // Rayons dans l'ordre où on les remplit : d'abord ceux à hauteur des yeux (vue « étagère »).
  const ROW_ORDER = [4, 5, 3, 6, 2, 1, 0];
  const BAY_ORDER = [2, 1, 3, 0, 4];
  const BOOK_H = 1;            // hauteur d'un livre (comme le livre du bureau)

  /** Couleur moyenne d'une image (pour le dos et la couverture arrière). */
  function averageColor(img) {
    const c = document.createElement('canvas');
    c.width = c.height = 6;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0, 6, 6);
    const d = g.getImageData(0, 0, 6, 6).data;
    let r = 0, gg = 0, b = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; gg += d[i + 1]; b += d[i + 2]; }
    const n = d.length / 4;
    return [r / n, gg / n, b / n];
  }
  const hasCJK = (s) => /[　-鿿가-힯]/.test(s);

  /** Dessine le dos d'un livre : couleur tirée de la couverture, titre vertical, numéro de tome, un morceau de l'illustration en bas. */
  function spineCanvas(title, vol, img, base) {
    const W = 96, Hc = 768;
    const c = document.createElement('canvas');
    c.width = W;
    c.height = Hc;
    const g = c.getContext('2d');
    const [r, gg, b] = base;
    // Fond : la couleur de la couverture, assagie (moins saturée, un peu plus sombre).
    const l = (r + gg + b) / 3;
    const k = 0.55;
    const bg = [l + (r - l) * k, l + (gg - l) * k, l + (b - l) * k].map((v) => Math.round(v * 0.82));
    g.fillStyle = `rgb(${bg[0]},${bg[1]},${bg[2]})`;
    g.fillRect(0, 0, W, Hc);
    // Bas du dos : une bande de l'illustration de couverture, fondue vers la couleur du fond.
    if (img) {
      const ih = Hc * 0.34;
      g.save();
      g.beginPath();
      g.rect(0, Hc - ih - 60, W, ih + 60);
      g.clip();
      const scale = (ih + 60) / img.height;
      const dw = img.width * scale;
      g.drawImage(img, (W - dw) / 2 - dw * 0.15, Hc - ih - 60, dw, ih + 60);
      g.restore();
      const grad = g.createLinearGradient(0, Hc - ih - 60, 0, Hc - ih + 40);
      grad.addColorStop(0, `rgb(${bg[0]},${bg[1]},${bg[2]})`);
      grad.addColorStop(1, `rgba(${bg[0]},${bg[1]},${bg[2]},0)`);
      g.fillStyle = grad;
      g.fillRect(0, Hc - ih - 61, W, 102);
    }
    const light = l < 140;
    const ink = light ? '#f3ead8' : '#2a2219';
    g.fillStyle = ink;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const serif = '"Reader Serif", "Noto Serif", "Noto Serif CJK JP", "Noto Sans CJK JP", serif';
    const text = (title || '').trim();
    const top = 46, avail = Hc * (img ? 0.56 : 0.8) - top;
    if (hasCJK(text)) {
      // Écriture verticale : un caractère sous l'autre.
      const chars = [...text].slice(0, 9);
      const size = Math.min(48, avail / chars.length);
      g.font = `500 ${size}px ${serif}`;
      chars.forEach((ch, i) => g.fillText(ch, W / 2, top + size * (i + 0.5)));
    } else {
      // Titre latin : tourné d'un quart de tour, lu de haut en bas.
      g.save();
      g.translate(W / 2, top);
      g.rotate(PI / 2);
      let size = 40;
      g.font = `500 ${size}px ${serif}`;
      const w = g.measureText(text).width;
      if (w > avail) { size = Math.max(20, (size * avail) / w); g.font = `500 ${size}px ${serif}`; }
      g.textAlign = 'left';
      g.fillText(text.length > 40 ? text.slice(0, 38) + '…' : text, 0, 0);
      g.restore();
    }
    if (vol) {
      g.font = `600 34px ${serif}`;
      g.fillStyle = img ? '#f3ead8' : ink;
      g.shadowColor = 'rgba(0,0,0,.6)';
      g.shadowBlur = img ? 6 : 0;
      g.fillText(String(vol), W / 2, Hc - 44);
      g.shadowBlur = 0;
    }
    // Un filet doré en haut, comme une reliure.
    g.fillStyle = light ? 'rgba(230,200,140,.55)' : 'rgba(80,60,30,.4)';
    g.fillRect(14, 22, W - 28, 2);
    return c;
  }

  /** Texture des tranches de pages (fines lignes crème). */
  function pagesTexture() {
    const c = document.createElement('canvas');
    c.width = 4;
    c.height = 64;
    const g = c.getContext('2d');
    for (let y = 0; y < 64; y++) { const v = 222 + Math.floor(Math.random() * 22); g.fillStyle = `rgb(${v},${v - 6},${v - 20})`; g.fillRect(0, y, 4, 1); }
    const t = new T.CanvasTexture(c);
    t.encoding = T.sRGBEncoding;
    t.wrapS = t.wrapT = T.RepeatWrapping;
    return t;
  }

  /* ------------------------------------------------------------------------------------------
     La carte « Reprendre la lecture », posée sur le bureau à droite du livre
     ------------------------------------------------------------------------------------------ */
  function noteCanvas(kicker, title, line) {
    const W = 640, Hc = 420;
    const c = document.createElement('canvas');
    c.width = W;
    c.height = Hc;
    const g = c.getContext('2d');
    // Papier aux bords déchirés : un contour légèrement irrégulier.
    g.beginPath();
    const pts = [];
    const jag = (n, f) => { for (let i = 0; i <= n; i++) pts.push(f(i / n, (Math.random() - 0.5) * 5)); };
    jag(40, (t, j) => [18 + t * (W - 36), 16 + j]);
    jag(26, (t, j) => [W - 18 + j, 16 + t * (Hc - 32)]);
    jag(40, (t, j) => [W - 18 - t * (W - 36), Hc - 16 + j]);
    jag(26, (t, j) => [18 + j, Hc - 16 - t * (Hc - 32)]);
    pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.closePath();
    const paper = g.createLinearGradient(0, 0, W, Hc);
    paper.addColorStop(0, '#f6efe0');
    paper.addColorStop(1, '#ebe0ca');
    g.fillStyle = paper;
    g.fill();
    // Grain du papier.
    g.save();
    g.clip();
    for (let i = 0; i < 1400; i++) { g.fillStyle = `rgba(120,90,50,${Math.random() * 0.05})`; g.fillRect(Math.random() * W, Math.random() * Hc, 2, 2); }
    g.restore();
    const serif = '"Reader Serif", "Noto Serif", serif';
    g.fillStyle = '#7d6a55';
    g.font = `600 22px ${serif}`;
    g.textAlign = 'center';
    g.fillText(kicker.toUpperCase().split('').join(String.fromCharCode(8202)), W / 2, 110);
    g.fillStyle = 'rgba(125,106,85,.45)';
    g.fillRect(W / 2 - 150, 132, 300, 1.5);
    g.fillStyle = '#3a2f24';
    g.font = `400 40px ${serif}`;
    const t = title.length > 30 ? title.slice(0, 28) + '…' : title;
    g.fillText(t, W / 2, 200);
    g.font = `400 46px ${serif}`;
    g.fillText(line, W / 2, 278);
    // Un petit brin de feuillage dessiné à l'encre.
    g.strokeStyle = 'rgba(80,64,46,.55)';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(W - 150, 330);
    g.quadraticCurveTo(W - 110, 300, W - 78, 250);
    g.stroke();
    for (let i = 0; i < 6; i++) {
      const t2 = i / 6, x = lerp(W - 150, W - 82, t2), y = lerp(330, 258, t2) + 6 * Math.sin(t2 * 3);
      for (const s of [-1, 1]) {
        g.beginPath();
        g.ellipse(x + s * 12, y - 6, 12, 5, s * 0.7 - 0.6, 0, 2 * PI);
        g.stroke();
      }
    }
    return c;
  }

  /* ==========================================================================================
     ROOM : la pièce, attachée à la scène de book3d.js
     ========================================================================================== */
  class Room {
    constructor(book) {
      this.book = book;
      this.ready = false;
      this.group = new T.Group();
      this.group.scale.setScalar(S);
      this.uni = { uNight: { value: 0 } };
      this.nightLoaded = false;
      this.books = [];            // { rec, mesh, base: {x,y,z}, t, goal }
      this.shelfGroup = new T.Group();
      this.view = 0;              // 0 : bureau … 1 : étagère
      this.viewGoal = 0;
      this.pan = { x: 0, y: 0 };  // déplacement le long de l'étagère (unités)
      this.panNow = { x: 0, y: 0 };
      this.hover = null;
      this.selected = null;
      this.ray = new T.Raycaster();
      this.onSelect = () => {};
      this.edgeTex = pagesTexture();
      this.edgeMat = new T.MeshLambertMaterial({ map: this.edgeTex });
      this.geo = new T.BoxGeometry(1, 1, 1);
    }

    async load() {
      const r = this.book.renderer;
      const [manifest, glb] = await Promise.all([fetch('room/room.json').then((x) => x.json()), loadGLB('room/room.glb')]);
      this.manifest = manifest;
      const loads = [];
      this.mats = {};
      for (const m of glb.meshes) {
        const g = m.node.name.replace(/^bake_/, '');
        const masked = (manifest.masked || []).includes(g);
        const mat = new T.ShaderMaterial({
          uniforms: { dayMap: { value: null }, nightMap: { value: null }, maskMap: { value: null }, uNight: this.uni.uNight, uHasNight: { value: 0 } },
          vertexShader: BAKED_VS, fragmentShader: BAKED_FS,
          defines: masked ? { MASKED: 1 } : {},
          side: masked || (manifest.double || []).includes(g) ? T.DoubleSide : T.FrontSide,
        });
        if (masked) loads.push(loadTexture(`room/${g}_mask.png`, r, 1).then((t) => { t.generateMipmaps = false; t.minFilter = T.LinearFilter; mat.uniforms.maskMap.value = t; }));
        this.mats[g] = mat;
        const mesh = new T.Mesh(m.geometry, mat);
        mesh.position.copy(m.node.pos);
        mesh.quaternion.copy(m.node.quat);
        mesh.scale.copy(m.node.scale);
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        mesh.name = m.node.name;
        this.group.add(mesh);
        loads.push(loadTexture(`room/${g}_day.jpg`, r, g === 'desk' ? 8 : 4).then((t) => { mat.uniforms.dayMap.value = t; }));
      }
      await Promise.all(loads);
      this.group.updateMatrixWorld(true);

      // Repères (en mètres, déjà « y vers le haut ») → unités de l'application.
      const N = glb.nodes;
      const at = (name) => (N[name] ? N[name].pos.clone().multiplyScalar(S) : null);
      const cam = (name) => {
        const n = N[name];
        return { pos: n.pos.clone().multiplyScalar(S), quat: n.quat.clone(), fov: (n.camera.yfov * 180) / PI };
      };
      this.views = { home: cam('cam_home'), shelf: cam('cam_shelf') };
      this.lampHead = at('lamp_head');
      this.sunFrom = N.sun_from ? N.sun_from.pos.clone().normalize() : new T.Vector3(-1, 0.5, 0.5).normalize();
      this.slots = Object.values(N).filter((n) => n.name.startsWith('slot_')).map((n) => ({
        x: n.pos.x * S, y: n.pos.y * S, z: n.pos.z * S,
        width: n.extras.width * S, depth: n.extras.depth * S, height: n.extras.height * S,
        row: n.extras.row, bay: n.extras.bay,
      }));
      this.slots.sort((a, b) => ROW_ORDER.indexOf(a.row) - ROW_ORDER.indexOf(b.row) || BAY_ORDER.indexOf(a.bay) - BAY_ORDER.indexOf(b.bay) || a.x - b.x);

      // La carte « Reprendre la lecture » (posée sur le bureau, à droite du livre).
      this.noteTex = new T.CanvasTexture(document.createElement('canvas'));
      this.noteTex.encoding = T.sRGBEncoding;
      this.noteTex.anisotropy = 8;
      this.note = new T.Mesh(new T.PlaneGeometry(0.86, 0.565), new T.MeshLambertMaterial({ map: this.noteTex, transparent: true, alphaTest: 0.5 }));
      this.note.rotation.x = -PI / 2;
      this.note.rotation.z = -0.08;
      this.note.position.set(1.25, 0.004, 0.45);
      this.note.receiveShadow = true;
      this.note.visible = false;

      // Les ombres du livre sur le bureau cuit : une surface transparente qui ne montre que l'ombre.
      this.catcher = new T.Mesh(new T.PlaneGeometry(8.6, 4.1), new T.ShadowMaterial({ opacity: 0.42 }));
      this.catcher.rotation.x = -PI / 2;
      this.catcher.position.set(0, 0.0005, 0.05);
      this.catcher.receiveShadow = true;

      this.ready = true;
      this.book.attachRoom(this);
      return this;
    }

    /** Les textures de nuit ne sont chargées qu'à la première tombée de la nuit. */
    ensureNight() {
      if (this.nightLoaded) return;
      this.nightLoaded = true;
      for (const [g, mat] of Object.entries(this.mats)) {
        loadTexture(`room/${g}_night.jpg`, this.book.renderer, 4).then((t) => {
          mat.uniforms.nightMap.value = t;
          mat.uniforms.uHasNight.value = 1;
          this.book.invalidate();
        }).catch((e) => console.warn(e));
      }
    }

    /* ----- La carte posée sur le bureau ----- */
    setNote(note) {
      if (!this.note) return;
      this.noteWanted = !!note;
      if (!note) { this.book.invalidate(); return; }
      this.noteTex.image = noteCanvas(note.kicker, note.title, note.line);
      this.noteTex.needsUpdate = true;
      this.book.invalidate();
    }
    hitNote(cx, cy) {
      if (!this.note || !this.note.visible || this.view > 0.05) return false;
      this.setRay(cx, cy);
      return this.ray.intersectObject(this.note, false).length > 0;
    }

    /* ----- Caméra de l'étagère (avec le déplacement le long des rayons) ----- */
    /** Champ de vision vertical pour une fenêtre de proportions aspect : les vues ont été cadrées dans
     *  Blender pour 1480 × 960 ; une fenêtre plus étroite (moitié d'écran, portrait) élargit le champ
     *  pour garder la même largeur de scène, au lieu de rogner les côtés (la carte, la lampe, la tasse).
     *  maxGain limite l'élargissement (l'étagère : au-delà, on verrait le plafond). */
    fitFov(fov, aspect, maxGain = 2) {
      const REF = 1480 / 960;
      if (!(aspect > 0) || aspect >= REF) return fov;
      const t = Math.tan((fov * PI) / 360) * Math.min(maxGain, REF / aspect);
      return Math.min(100, (Math.atan(t) * 360) / PI);
    }
    shelfPose() {
      const v = this.views.shelf;
      return { pos: v.pos.clone().add(new T.Vector3(this.panNow.x, this.panNow.y, 0)), quat: v.quat, fov: v.fov };
    }
    panBy(dx, dy) {
      this.pan.x = clamp(this.pan.x + dx, -4.2, 4.2);
      this.pan.y = clamp(this.pan.y + dy, -3.2, 2.2);
      this.book.invalidate();
    }

    toShelf() { this.viewGoal = 1; this.setHover(null); this.book.invalidate(); }
    toDesk() { this.viewGoal = 0; this.select(null); this.setHover(null); this.book.invalidate(); }
    get atShelf() { return this.viewGoal === 1; }

    /* ----- Les livres de la bibliothèque sur l'étagère ----- */
    /** list : fiches triées (séries groupées). describe(rec) → { title, vol }. */
    setBooks(list, describe) {
      for (const b of this.books) { this.shelfGroup.remove(b.mesh); b.mats.forEach((m, i) => { if (i < 2 || i === 4) { if (m.map && m.map !== this.edgeTex) m.map.dispose(); m.dispose(); } }); }
      this.books = [];
      this.describe = describe;
      let si = 0, cursor = 0;
      for (const rec of list) {
        const th = 0.03 + clamp(rec.pages || 180, 40, 1200) * 0.00045;
        let slot = this.slots[si];
        while (slot && cursor + th > slot.width - 0.04) { si++; cursor = 0; slot = this.slots[si]; }
        if (!slot) break;   // étagère pleine (des centaines de livres) : les autres restent dans la collection
        const depth = Math.min(slot.depth - 0.05, 0.72);
        const x = slot.x + 0.04 + cursor + th / 2;
        cursor += th + 0.012;
        const base = new T.Vector3(x, slot.y + BOOK_H / 2 + 0.001, slot.z - depth / 2 - 0.02);
        const b = { rec, th, depth, base, t: 0, goal: 0, mats: null, mesh: null };
        this.buildBook(b);
        this.books.push(b);
      }
      if (this.selected && !this.books.some((b) => b.rec === this.selected.rec)) this.selected = null;
      this.book.invalidate();
    }

    buildBook(b) {
      const d = this.describe ? this.describe(b.rec) : { title: b.rec.title, vol: '' };
      const back = new T.MeshLambertMaterial({ color: 0x3a2a20 });
      const front = new T.MeshLambertMaterial({ color: 0x3a2a20 });
      const spineTex = new T.CanvasTexture(spineCanvas(d.title, d.vol, null, [70, 52, 40]));
      spineTex.encoding = T.sRGBEncoding;
      spineTex.anisotropy = 4;
      const spine = new T.MeshLambertMaterial({ map: spineTex });
      // Faces de la boîte : +x, -x, +y, -y, +z (le dos, vers nous), -z (la gouttière, contre le fond).
      const rtl = !!(b.rec.meta && b.rec.meta.rtl);
      b.mats = rtl ? [back, front, this.edgeMat, this.edgeMat, spine, this.edgeMat] : [front, back, this.edgeMat, this.edgeMat, spine, this.edgeMat];
      b.front = front;
      b.back = back;
      b.spine = spine;
      b.mesh = new T.Mesh(this.geo, b.mats);
      b.mesh.scale.set(b.th, BOOK_H, b.depth);
      b.mesh.position.copy(b.base);
      b.mesh.userData.book = b;
      this.shelfGroup.add(b.mesh);
      this.paintBook(b, d);
    }

    /** Pose la couverture (et la couleur qu'on en tire) sur un livre, dès que l'image est chargée. */
    paintBook(b, d) {
      const rec = b.rec;
      if (!rec.thumb) return;
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        if (!b.mesh.parent) return;
        const avg = averageColor(img);
        const cover = new T.Texture(img);
        cover.encoding = T.sRGBEncoding;
        cover.anisotropy = 4;
        cover.needsUpdate = true;
        b.front.map = cover;
        b.front.color.set(0xffffff);
        b.front.needsUpdate = true;
        const c = new T.Color(avg[0] / 255, avg[1] / 255, avg[2] / 255).convertSRGBToLinear().multiplyScalar(0.7);
        b.back.color.copy(c);
        b.spine.map.image = spineCanvas(d.title, d.vol, img, avg);
        b.spine.map.needsUpdate = true;
        b.aspect = img.width / img.height;
        this.book.invalidate();
      };
      img.src = F.COVER_BASE + rec.thumb;
    }

    /** Une fiche a changé (couverture ou informations arrivées) : on repeint son livre. */
    refresh(rec) {
      const b = this.books.find((x) => x.rec === rec || x.rec.key === rec.key);
      if (b) { b.rec = rec; this.paintBook(b, this.describe ? this.describe(rec) : { title: rec.title, vol: '' }); }
    }

    /* ----- Pointeur sur l'étagère ----- */
    setRay(cx, cy) {
      const rect = this.book.rect;
      this.ray.setFromCamera({ x: ((cx - rect.left) / rect.width) * 2 - 1, y: -((cy - rect.top) / rect.height) * 2 + 1 }, this.book.camera);
    }
    pick(cx, cy) {
      this.setRay(cx, cy);
      const hit = this.ray.intersectObjects(this.books.map((b) => b.mesh), false)[0];
      return hit ? hit.object.userData.book : null;
    }
    setHover(b) {
      if (b === this.hover) return;
      if (this.hover && this.hover !== this.selected) this.hover.goal = 0;
      this.hover = b;
      if (b && b !== this.selected) b.goal = 0.22;
      this.book.invalidate();
    }
    select(b) {
      if (this.selected && this.selected !== b) this.selected.goal = this.selected === this.hover ? 0.22 : 0;
      this.selected = b;
      if (b) b.goal = 1;
      this.onSelect(b ? b.rec : null);
      this.book.invalidate();
    }
    /** Point de l'écran où afficher la carte du livre choisi (à droite du livre sorti). */
    cardAnchor() {
      const b = this.selected;
      if (!b || b.t < 0.6) return null;
      const rect = this.book.rect;
      const p = b.mesh.position.clone().add(new T.Vector3(b.depth * 0.55 + 0.12, -0.05, 0)).project(this.book.camera);
      return { x: rect.left + ((p.x + 1) / 2) * rect.width, y: rect.top + ((1 - p.y) / 2) * rect.height };
    }

    /**
     * Une image d'animation (appelée par book3d.loop). Renvoie vrai tant que quelque chose bouge.
     * Un livre « sorti » (t → 1) avance hors du rayon, se tourne pour montrer sa couverture, et se
     * penche un peu vers nous.
     */
    update(dt) {
      let busy = false;
      const ease = (x) => x * x * (3 - 2 * x);
      if (this.view !== this.viewGoal) {
        this.view = clamp(this.view + (this.viewGoal > this.view ? dt : -dt) / 1.6, 0, 1);
        busy = true;
      }
      for (const k of ['x', 'y']) {
        if (Math.abs(this.panNow[k] - this.pan[k]) > 1e-3) { this.panNow[k] = damp(this.panNow[k], this.pan[k], 8, dt); busy = true; } else this.panNow[k] = this.pan[k];
      }
      for (const b of this.books) {
        if (Math.abs(b.t - b.goal) < 1e-3) { if (b.t !== b.goal) { b.t = b.goal; } else continue; }
        b.t = damp(b.t, b.goal, b.goal > b.t ? 6 : 8, dt);
        busy = true;
        const t = b.t;
        const out = smooth(0, 0.45, t);             // sortir du rayon
        const turn = ease(smooth(0.3, 1, t));       // pivoter vers nous
        const rtl = !!(b.rec.meta && b.rec.meta.rtl);
        b.mesh.position.set(b.base.x, b.base.y + 0.06 * turn, b.base.z + out * (b.depth * 0.55 + 0.25) + turn * 0.9);
        b.mesh.rotation.set(-0.08 * turn, (rtl ? PI / 2 : -PI / 2) * turn, 0);
      }
      const n = this.book.night;
      this.uni.uNight.value = n;
      if (n > 0) this.ensureNight();
      return busy;
    }
    /** Ease de la transition bureau ↔ étagère. */
    get viewEase() { const v = this.view; return v < 0.5 ? 4 * v * v * v : 1 - Math.pow(-2 * v + 2, 3) / 2; }
  }

  F.Room = Room;
})();
