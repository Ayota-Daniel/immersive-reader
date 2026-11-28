/* ============================================================================================
   Immersive Reader — app.js : L'APPLICATION AUTOUR DU LIVRE
   ============================================================================================

   book3d.js s'occupe du livre en 3D ; ce fichier s'occupe de tout le reste :
     • les préférences (réglages mémorisés sur l'ordinateur, dans localStorage) ;
     • la bibliothèque (liste des livres, couvertures, progression — stockée dans IndexedDB),
       affichée en grille de couvertures ou en étagère de tranches ;
     • le panneau Réglages, généré à partir d'une simple description (SCHEMA) ;
     • les gestes : clic pour tourner, glisser pour tirer une page, molette pour zoomer ;
     • le clavier, le glisser-déposer de fichiers, le petit bruit de papier.

   Trois « vues » se succèdent, notées dans <body data-view="…"> (le CSS s'en sert) :
     home    : le bureau (vide, ou avec le livre fermé et la carte « Reprendre la lecture ») ;
     reading : le livre ouvert ;
   et deux panneaux superposables : la bibliothèque (classe lib-open) et les réglages (set-open).

   VERSION TAURI / RUST : la page ne lit plus aucun fichier. Les livres sont ouverts et rendus par
   Rust (src-tauri/src), la bibliothèque est tenue par Rust (library.json + couvertures JPEG sur le
   disque, au lieu d'IndexedDB et de couvertures en data-URL). Les fichiers déposés sur la fenêtre
   arrivent par Tauri avec leur vrai chemin : un livre déposé peut donc être rouvert plus tard.
   ============================================================================================ */
window.Reader.start = function () {
  'use strict';
  const F = window.Reader;
  const $ = (id) => document.getElementById(id);
  const body = document.body;
  const stage = $('stage');
  // Accès au système, par les commandes Rust (src-tauri/src/lib.rs).
  const invoke = F.invoke;
  const native = {
    stat: (path) => invoke('stat_book', { path }),                 // → { path, name, size } ou null
    pickBooks: () => invoke('pick_books'),                          // fenêtre native « Ouvrir »
    pickFolder: () => invoke('pick_folder'),                        // fenêtre native « Choisir un dossier »
    scanFolder: (dir) => invoke('scan_folder', { dir }),            // tous les PDF/CBZ d'un dossier
    onOpen: (cb) => F.TAURI.event.listen('open-path', (e) => cb(e.payload)),  // livre transmis par le système
    takePending: () => invoke('take_pending'),                      // livre passé en ligne de commande
  };
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  // Raccourci pour créer un élément HTML avec une classe et un texte.
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

  /* ---------- Préférences (gardées sur cet ordinateur uniquement, dans localStorage) ---------- */
  const store = {
    get(k, d) { try { const v = localStorage.getItem('reader:' + k); return v === null ? d : JSON.parse(v); } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem('reader:' + k, JSON.stringify(v)); } catch (_) { /* navigation privée : on ignore */ } },
  };
  // Valeurs d'origine de chaque réglage (le bouton « Rétablir » y revient).
  const DEFAULTS = {
    lang: (navigator.language || 'en').toLowerCase().startsWith('fr') ? 'fr' : 'en',
    speed: 1, curl: 1.3, twist: 1, parallax: true,
    rtl: true, tilt: 14, wheel: 'zoom',
    theme: 'day', desk: 'noyer', mug: true, paper: 0.2,
    lampPower: 1, lampWarmth: 0.4, lampRadius: 0.5, lampFollow: false, lampFlicker: false,
    sound: true, volume: 0.6,
    sort: 'recent', libView: 'grid', folder: null, lastKey: null,   // tri, vue de la bibliothèque, dossier suivi, dernier livre lu
  };
  const prefs = Object.assign({}, DEFAULTS, store.get('prefs', {}));
  const savePrefs = () => store.set('prefs', prefs);

  /* ---------- Textes : t('clé', { n: 3 }) renvoie le texte dans la langue choisie ---------- */
  function t(key, vars) {
    let s = (F.STR[prefs.lang] || F.STR.en)[key];
    if (s === undefined) s = F.STR.en[key] !== undefined ? F.STR.en[key] : key;
    if (vars) for (const k of Object.keys(vars)) s = s.replace('{' + k + '}', vars[k]);
    return s;
  }
  /** Remplit tous les éléments marqués data-t, data-t-title et data-t-ph dans la langue courante. */
  function applyLang() {
    document.documentElement.lang = prefs.lang;
    document.querySelectorAll('[data-t]').forEach((n) => { n.textContent = t(n.dataset.t); });
    document.querySelectorAll('[data-t-title]').forEach((n) => { n.title = t(n.dataset.tTitle); n.setAttribute('aria-label', n.title); });
    document.querySelectorAll('[data-t-ph]').forEach((n) => { n.placeholder = t(n.dataset.tPh); });
  }
  /** Petit message en bas de l'écran, qui disparaît tout seul. */
  function toast(msg, ms) {
    const n = $('toast');
    n.textContent = msg;
    n.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => n.classList.remove('show'), ms || 4200);
  }
  // Transforme un code d'erreur ('bad-pdf', 'cbr'…) en phrase lisible.
  const errorText = (err) => { const k = 'err.' + (err && err.message); return F.STR.en[k] !== undefined ? t(k) : t('err.generic'); };

  /* ---------- Mémoire de la bibliothèque (tenue par Rust : library.json + dossier covers/) ----------
     Une fiche par livre : { key, name, size, title, path, thumb, page, pages, last, added }.
     key = « nom|taille », ce qui reconnaît un même fichier même s'il a été déplacé.
     thumb = nom du fichier de couverture, servi par Rust à l'adresse F.COVER_BASE + thumb. */
  const db = {
    all: () => invoke('library_all').catch(() => []),
    put: (rec) => invoke('library_put', { rec }).catch((e) => console.warn('library', e)),
    del: (key) => invoke('library_delete', { key }).catch(() => {}),
  };
  const coverUrl = (rec) => (rec.thumb ? 'url("' + F.COVER_BASE + rec.thumb + '")' : '');

  /* ---------- Son : un souffle de papier, fabriqué à partir de bruit (aucun fichier audio) ----------
     kind = 'page' (froissement qui monte puis redescend), 'open' ou 'close' (bruit sourd du livre). */
  let audio = null;
  function paperSound(kind) {
    if (!prefs.sound || prefs.volume <= 0) return;
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === 'suspended') audio.resume();
      const dur = (kind === 'page' ? 0.36 : 0.5) / Math.pow(prefs.speed, 0.5);
      const sr = audio.sampleRate;
      const buf = audio.createBuffer(1, Math.floor(sr * dur), sr);
      const d = buf.getChannelData(0);
      let lp = 0;
      for (let i = 0; i < d.length; i++) {
        const x = i / d.length;
        const env = kind === 'page' ? Math.pow(Math.sin(Math.PI * Math.pow(x, 0.7)), 2.2) : Math.pow(1 - x, 3) * Math.min(1, x * 40);
        lp += (Math.random() * 2 - 1 - lp) * 0.5;
        d[i] = lp * env * (0.75 + 0.25 * Math.sin(x * 70 + Math.random()));
      }
      const src = audio.createBufferSource();
      src.buffer = buf;
      const bp = audio.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = 0.7;
      const at = audio.currentTime;
      if (kind === 'page') {
        bp.frequency.setValueAtTime(1500, at);
        bp.frequency.exponentialRampToValueAtTime(4200, at + dur * 0.6);
        bp.frequency.exponentialRampToValueAtTime(2200, at + dur);
      } else {
        bp.frequency.setValueAtTime(kind === 'close' ? 260 : 900, at);
        bp.frequency.exponentialRampToValueAtTime(kind === 'close' ? 120 : 2400, at + dur);
      }
      const gain = audio.createGain();
      gain.gain.value = (kind === 'page' ? 0.18 : 0.26) * prefs.volume;
      src.connect(bp).connect(gain).connect(audio.destination);
      src.start(at + (kind === 'close' ? 0.95 / Math.pow(prefs.speed, 0.6) : 0));
    } catch (_) { /* pas de son disponible */ }
  }

  /* ---------- Le livre ---------- */
  let current = null; // fiche du livre posé sur le bureau (ou du livre d'exemple)
  let saveTimer = 0;
  // Création de la scène 3D. Si WebGL n'est pas disponible, on affiche une explication au lieu de boutons inertes.
  let book;
  try {
    book = new F.Book3D(stage, {
      change(info) { updateWhere(info); scheduleSave(); },
      state(s) {
        if (s === 'open') { setView('reading'); showHud(2600); }
        if (s === 'closing' || s === 'closed') { setView('home'); updateResume(); }
      },
      turn: paperSound,
    });
  } catch (err) {
    console.error(err);
    applyLang();
    document.querySelector('#empty p').textContent = t('err.no3d');
    document.querySelector('.actions').hidden = true;
    return;
  }
  window.addEventListener('resize', () => book.resize());

  /** Transmet les préférences au moteur 3D et au CSS (thème jour/nuit, couleur du texte sur le bureau). */
  function applyPrefs() {
    body.dataset.theme = prefs.theme;
    // Le texte posé directement sur le bureau doit contraster avec lui (clair sur bois foncé, foncé sur lin).
    body.dataset.tone = prefs.theme === 'night' || prefs.desk === 'noyer' || prefs.desk === 'ardoise' ? 'dark' : 'light';
    book.setTilt(prefs.tilt);
    book.setOptions({
      speed: prefs.speed, curl: prefs.curl, twist: prefs.twist, parallax: prefs.parallax,
      theme: prefs.theme, desk: prefs.desk, mug: prefs.mug, paper: prefs.paper,
      lamp: { power: prefs.lampPower, warmth: prefs.lampWarmth, radius: prefs.lampRadius, follow: prefs.lampFollow, flicker: prefs.lampFlicker },
    });
  }

  /** Change de vue : 'home' (bureau) ou 'reading' (lecture). */
  function setView(v) {
    if (body.dataset.view === v) return;
    body.dataset.view = v;
    stage.classList.remove('zoomed', 'pulling', 'moving', 'over-book');
    if (v !== 'reading') body.classList.remove('hud');
  }

  /** Met à jour la barre du bas : position dans le livre et numéros des pages affichées. */
  function updateWhere(info) {
    const scrub = $('scrub');
    scrub.max = info.max;
    scrub.value = info.pos;
    scrub.dir = info.rtl ? 'rtl' : 'ltr';
    const shown = [info.left, info.right].filter((i) => i >= 0).map((i) => i + 1).sort((a, b) => a - b);
    $('where').textContent = (shown.length ? shown.join('–') : '·') + ' / ' + info.pageCount;
    syncSettings();
  }
  /** Met à jour la carte « Reprendre la lecture » posée à côté du livre fermé. */
  function updateResume() {
    body.classList.toggle('has-book', !!current);
    if (!current || !book.source) return;
    const page = book.currentPage();
    const r = $('resume');
    r.querySelector('.k').textContent = t(page > 1 ? 'resume.k' : 'resume.new');
    r.querySelector('.t').textContent = book.source.title;
    r.querySelector('.m').textContent = t('resume.page', { a: page + 1, b: book.source.pageCount });
  }

  // La progression est enregistrée 0,4 s après le dernier changement (pas à chaque image).
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveProgress, 400);
  }
  /** Enregistre la page courante, le sens de lecture et l'appariement du livre ouvert. */
  async function saveProgress() {
    if (!current || !book.source) return;
    const info = book.info();
    const page = book.currentPage();
    store.set('book:' + current.key, { page, rtl: info.rtl, shift: info.shift });
    if (current.sample) return;
    current.page = page;
    current.pages = info.pageCount;
    current.last = Date.now();
    await db.put(current);
  }
  /** Pose un livre sur le bureau, à la page où on l'avait laissé. autoOpen : l'ouvrir tout seul juste après. */
  async function placeBook(source, rec, autoOpen) {
    if (current) await saveProgress();
    const saved = store.get('book:' + rec.key, null);
    current = rec;
    await book.setBook(source, {
      rtl: saved ? saved.rtl : rec.sample ? false : prefs.rtl,
      shift: saved ? saved.shift : false,
      page: saved ? saved.page : 0,
    });
    $('title').textContent = source.title;
    if (!rec.sample) { prefs.lastKey = rec.key; savePrefs(); }
    setView('home');
    updateResume();
    closeLibrary();
    scheduleSave();
    clearTimeout(placeBook.timer);
    if (autoOpen) placeBook.timer = setTimeout(() => { if (current === rec && book.state === 'closed') book.open(); }, 850);
  }

  /* ---------- Bibliothèque ---------- */
  let shelf = [];              // toutes les fiches de livres
  const keyOf = (name, size) => name + '|' + size;
  const titleOf = (name) => name.replace(/\.(pdf|cbz|zip)$/i, '');

  /** Chemin du fichier d'un livre de la bibliothèque, s'il est toujours là. ask = vrai : prévenir s'il manque. */
  async function inputFor(rec, ask) {
    if (rec.path && (await native.stat(rec.path))) return rec.path;
    if (ask) toast(t('lib.missing'));
    return null;
  }

  /** Ajoute des livres à la bibliothèque (sans doublon). items : [{ name, size, path }]. Renvoie leurs fiches. */
  async function addBooks(items, quiet) {
    let added = 0;
    const out = [];
    for (const it of items) {
      if (!/\.(pdf|cbz|zip)$/i.test(it.name)) continue;
      const key = keyOf(it.name, it.size);
      let rec = shelf.find((r) => r.key === key);
      if (!rec) {
        rec = { key, name: it.name, size: it.size, title: titleOf(it.name), added: Date.now() + added, last: 0, page: 0, pages: 0 };
        shelf.push(rec);
        added++;
      }
      if (it.path) rec.path = it.path;
      db.put(rec);
      out.push(rec);
    }
    if (!quiet) toast(t(added === 1 ? 'lib.added1' : added ? 'lib.added' : 'lib.added0', { n: added }), 2600);
    renderGrid();
    makeCovers();
    return out;
  }

  // Fabrication des couvertures en arrière-plan, un livre à la fois, pour ne pas ralentir l'interface.
  let coverJob = false;
  const coverFailed = new Set();
  function makeCovers() {
    if (coverJob) return;
    coverJob = true;
    (async () => {
      for (;;) {
        const rec = shelf.find((r) => !r.thumb && !coverFailed.has(r.key));
        if (!rec) break;
        try {
          if (!rec.path) throw new Error('unreachable');
          // Rust ouvre le livre, réduit la première page et l'enregistre en JPEG (la fiche est mise à jour par Rust).
          const c = await invoke('make_cover', { key: rec.key, path: rec.path });
          rec.thumb = c.thumb;
          rec.pages = rec.pages || c.pages;
          const card = document.querySelector('#grid li[data-key="' + CSS.escape(rec.key) + '"]');
          if (card) (card.classList.contains('spine') ? paintSpine : paintCard)(card, rec);
        } catch (err) {
          coverFailed.add(rec.key);
          if (err && err.message !== 'unreachable') console.warn('cover', rec.name, err);
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      coverJob = false;
    })();
  }

  /** Remplit une carte de la vue « couvertures » : image, titre, page atteinte, barre de progression. */
  function paintCard(li, rec) {
    const cover = li.querySelector('.cover');
    cover.style.backgroundImage = coverUrl(rec);
    cover.classList.toggle('blank', !rec.thumb);
    li.querySelector('.name').textContent = rec.title || rec.name;
    const done = rec.pages && rec.page >= rec.pages - 2;
    li.querySelector('.meta').textContent = !rec.last || !rec.page ? (rec.pages ? t('lib.pages', { n: rec.pages }) : t('lib.unread')) : done ? t('lib.done') : t('resume.page', { a: rec.page + 1, b: rec.pages });
    li.querySelector('.prog i').style.width = (rec.pages && rec.last ? Math.round((100 * (rec.page + 1)) / rec.pages) : 0) + '%';
  }

  /* Vue « étagère » : chaque livre est une tranche ; les tomes d'une même série partagent une couleur,
     comme sur une vraie étagère. Palette : [couleur de fond, couleur du texte]. */
  const SPINES = [['#f3efe6', '#26221d'], ['#1c1c1f', '#f1ece0'], ['#b3261e', '#fff3e4'], ['#1f3a5f', '#eef2f7'], ['#e07b28', '#231505'], ['#1f6f6b', '#eefaf7'], ['#e3b534', '#2a1f05'], ['#d4668a', '#fff7fa'], ['#2f5d3a', '#eef6ee'], ['#6b4a8a', '#f5eefb'], ['#8a8f98', '#16181b'], ['#7a3b24', '#fbeee2']];
  /** Devine la série et le numéro de tome à partir du nom (« Berserk Tome 03 » → Berserk, 3). */
  function seriesOf(rec) {
    const title = (rec.title || rec.name).replace(/^\s*[\[(][^\])]*[\])]\s*/, ''); // retire un préfixe [groupe] en tête
    const m = /^(.*?)[\s._-]*(?:tome|volume|vol\.?|t|v|#)?[\s._-]*0*(\d{1,3})\s*$/i.exec(title);
    return m && m[1].trim() ? { name: m[1].trim(), vol: m[2] } : { name: title, vol: '' };
  }
  const spineColor = new Map();   // série → indice de couleur (attribué dans l'ordre, pour que deux voisines diffèrent)
  /** Dessine une tranche : couleur de la série, épaisseur selon le nombre de pages, titre vertical, numéro de tome. */
  function paintSpine(li, rec) {
    const s = seriesOf(rec);
    let h = 0;
    for (const ch of s.name.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const [bg, fg] = SPINES[(spineColor.has(s.name) ? spineColor.get(s.name) : h) % SPINES.length];
    const open = li.querySelector('.open');
    open.style.setProperty('--bg', bg);
    open.style.setProperty('--fg', fg);
    open.style.width = Math.round(Math.max(24, Math.min(50, 20 + (rec.pages || 180) * 0.085))) + 'px';
    open.style.height = 158 + (h % 3) * 7 + 'px';
    li.querySelector('.art').style.backgroundImage = coverUrl(rec);
    li.querySelector('.peek').style.backgroundImage = coverUrl(rec);
    li.querySelector('.name').textContent = s.name;
    li.querySelector('.vol').textContent = s.vol;
    const started = rec.last && rec.page > 0;
    li.querySelector('.prog i').style.height = (started && rec.pages ? Math.round((100 * (rec.page + 1)) / rec.pages) : 0) + '%';
  }

  /** Affiche la bibliothèque (filtrée par la recherche, triée, en couvertures ou en étagère). */
  function renderGrid() {
    const q = $('libSearch').value.trim().toLowerCase();
    const list = shelf.filter((r) => !q || (r.title || r.name).toLowerCase().includes(q));
    const byTitle = (a, b) => { const x = seriesOf(a), y = seriesOf(b); return collator.compare(x.name, y.name) || Number(x.vol) - Number(y.vol) || collator.compare(a.name, b.name); };
    if (prefs.sort === 'title') list.sort(byTitle);
    else if (prefs.sort === 'progress') {
      const reading = (r) => (r.last && r.page > 0 && (!r.pages || r.page < r.pages - 2) ? 1 : 0);
      list.sort((a, b) => reading(b) - reading(a) || (b.last || 0) - (a.last || 0) || collator.compare(a.title || a.name, b.title || b.name));
    } else list.sort((a, b) => (b.last || 0) - (a.last || 0) || (b.added || 0) - (a.added || 0));

    const grid = $('grid');
    const shelfView = prefs.libView === 'shelf';
    if (shelfView) {
      spineColor.clear();
      for (const r of shelf.slice().sort(byTitle)) { const n = seriesOf(r).name; if (!spineColor.has(n)) spineColor.set(n, spineColor.size); }
    }
    grid.textContent = '';
    grid.classList.toggle('shelf', shelfView);
    const frag = document.createDocumentFragment();
    for (const rec of list) {
      const li = el('li', shelfView ? 'spine' : '');
      li.dataset.key = rec.key;
      const open = el('button', 'open');
      open.type = 'button';
      open.title = rec.title || rec.name;
      const prog = el('span', 'prog');
      prog.append(el('i'));
      if (shelfView) open.append(el('span', 'art'), el('span', 'name'), el('span', 'vol'), prog, el('span', 'peek'));
      else open.append(el('span', 'cover'), el('span', 'name'), el('span', 'meta'), prog);
      open.addEventListener('click', () => openRecord(rec));
      const forget = el('button', 'forget', '×');
      forget.type = 'button';
      forget.title = t('lib.remove');
      forget.addEventListener('click', async () => {
        shelf = shelf.filter((r) => r !== rec);
        await db.del(rec.key);
        renderGrid();
      });
      li.append(open, forget);
      (shelfView ? paintSpine : paintCard)(li, rec);
      frag.append(li);
    }
    grid.append(frag);
    $('libCount').textContent = shelf.length ? t(shelf.length === 1 ? 'lib.count1' : 'lib.count', { n: shelf.length }) : '';
    $('libEmpty').textContent = shelf.length ? (list.length ? '' : t('lib.none')) : t('lib.empty');
    $('libFolder').hidden = !(native && prefs.folder);
    $('libFolderPath').textContent = prefs.folder ? t('lib.folder', { p: prefs.folder }) : '';
    document.querySelectorAll('#libSort button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === prefs.sort)));
    document.querySelectorAll('#libView button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === prefs.libView)));
  }

  /** Ouvre un livre de la bibliothèque. */
  async function openRecord(rec) {
    body.classList.add('busy');
    try {
      const path = await inputFor(rec, true);
      if (!path) return;
      const source = await F.openPath(path);
      await placeBook(source, rec, true);
    } catch (err) {
      console.error(err);
      toast(errorText(err));
    } finally {
      body.classList.remove('busy');
    }
  }

  /** Ouvre le livre d'exemple intégré (dans la langue de l'interface). */
  async function openSample() {
    body.classList.add('busy');
    try { await placeBook(new F.SampleSource(prefs.lang), { key: 'sample:' + prefs.lang, sample: true }, true); }
    finally { body.classList.remove('busy'); }
  }

  /** Fichiers choisis ou déposés (chemins du disque) : tous rangés dans la bibliothèque ; s'il n'y en a qu'un, il est aussi ouvert. */
  async function takePaths(paths) {
    const items = (await Promise.all(paths.map((p) => native.stat(p).catch(() => null)))).filter(Boolean);
    if (!items.length) {
      if (paths.length === 1) toast(t(/\.cbr$/i.test(paths[0]) ? 'err.cbr' : 'err.unsupported'));
      return;
    }
    const recs = await addBooks(items, items.length === 1);
    if (recs.length === 1) openRecord(recs[0]);
  }

  /** Bouton « Fichiers » : la fenêtre native « Ouvrir ». */
  async function pickFiles() {
    const list = await native.pickBooks();
    if (!list.length) return;
    const recs = await addBooks(list, list.length === 1);
    if (recs.length === 1) openRecord(recs[0]);
  }

  /** Ajoute tous les PDF/CBZ du dossier suivi (appelé aussi à chaque lancement). */
  async function scanLinkedFolder(quiet) {
    if (!prefs.folder) return;
    const list = await native.scanFolder(prefs.folder);
    await addBooks(list, quiet);
  }
  /** Bouton « Dossier » : choisir un dossier entier (et ses sous-dossiers). */
  async function pickFolder() {
    const dir = await native.pickFolder();
    if (!dir) return;
    prefs.folder = dir;
    savePrefs();
    body.classList.add('busy');
    try { await scanLinkedFolder(false); } finally { body.classList.remove('busy'); }
  }

  function openLibrary() { closeSettings(); body.classList.add('lib-open'); $('library').setAttribute('aria-hidden', 'false'); renderGrid(); }
  function closeLibrary() { body.classList.remove('lib-open'); $('library').setAttribute('aria-hidden', 'true'); }

  /* ---------- Réglages ----------
     Le panneau n'est pas écrit à la main en HTML : il est généré à partir de SCHEMA.
     Chaque section = [titre, liste de réglages]. Types de réglage :
       range  : curseur (min, max, step, fmt = affichage de la valeur, ticks = libellés sous le curseur)
       toggle : interrupteur (hint = petite explication)
       seg    : choix parmi des boutons (options = [valeur, libellé])
     Pour ajouter un réglage : une ligne ici + une valeur dans DEFAULTS (+ ses textes dans strings.js). */
  const num = (v, d) => v.toFixed(d).replace('.', prefs.lang === 'fr' ? ',' : '.');
  const SCHEMA = [
    ['set.move', [
      { k: 'speed', type: 'range', min: 0.4, max: 1.6, step: 0.05, fmt: (v) => num(v, 2) + ' ×', ticks: ['set.speed.a', 'set.speed.b', 'set.speed.c'] },
      { k: 'curl', type: 'range', min: 0.5, max: 2.1, step: 0.05, ticks: ['set.curl.a', 'set.curl.b'] },
      { k: 'twist', type: 'range', min: 0, max: 2, step: 0.05, ticks: ['set.twist.a', 'set.twist.b'] },
      { k: 'parallax', type: 'toggle', hint: 'set.parallax.hint' },
    ]],
    ['set.read', [
      { k: 'rtl', type: 'seg', options: [[true, 'set.rtl.manga'], [false, 'set.rtl.west']] },
      { k: 'shift', type: 'toggle', hint: 'set.shift.hint' },
      { k: 'tilt', type: 'range', min: 0, max: 45, step: 1, fmt: (v) => Math.round(v) + '°', ticks: ['set.tilt.a', 'set.tilt.b'] },
      { k: 'wheel', type: 'seg', options: [['zoom', 'set.wheel.zoom'], ['turn', 'set.wheel.turn']] },
    ]],
    ['set.mood', [
      { k: 'theme', type: 'seg', options: [['day', 'set.theme.day'], ['night', 'set.theme.night']] },
      { k: 'desk', type: 'seg', options: [['noyer', 'set.desk.noyer'], ['chene', 'set.desk.chene'], ['lin', 'set.desk.lin'], ['ardoise', 'set.desk.ardoise']] },
      { k: 'paper', type: 'range', min: 0, max: 1, step: 0.02, ticks: ['set.paper.a', 'set.paper.b'] },
      { k: 'mug', type: 'toggle' },
    ]],
    ['set.lamp', [
      { k: 'lampPower', type: 'range', min: 0.5, max: 1.6, step: 0.02, fmt: (v) => Math.round(v * 100) + ' %' },
      { k: 'lampWarmth', type: 'range', min: 0, max: 1, step: 0.02, ticks: ['set.lampWarmth.a', 'set.lampWarmth.b'] },
      { k: 'lampRadius', type: 'range', min: 0, max: 1, step: 0.02, ticks: ['set.lampRadius.a', 'set.lampRadius.b'] },
      { k: 'lampFollow', type: 'toggle', hint: 'set.lampFollow.hint' },
      { k: 'lampFlicker', type: 'toggle' },
    ]],
    ['set.sound', [
      { k: 'sound', type: 'toggle', label: 'set.sound.on' },
      { k: 'volume', type: 'range', min: 0, max: 1, step: 0.02, fmt: (v) => Math.round(v * 100) + ' %' },
    ]],
    ['set.lang', [
      { k: 'lang', type: 'seg', options: [['fr', 'Français'], ['en', 'English']], raw: true },
    ]],
  ];
  // shift et rtl sont propres au livre ouvert ; les autres réglages sont des préférences générales.
  const getSetting = (k) => (k === 'shift' ? book.shift : k === 'rtl' ? (book.source ? book.rtl : prefs.rtl) : prefs[k]);
  /** Change un réglage, l'enregistre et l'applique immédiatement. */
  function setSetting(k, v) {
    if (k === 'shift') book.setShift(v);
    else if (k === 'rtl') { prefs.rtl = v; book.setDirection(v); }
    else prefs[k] = v;
    savePrefs();
    if (k === 'lang') { applyLang(); renderSettings(); renderGrid(); updateResume(); return; }
    applyPrefs();
    if (k === 'sound' && v) paperSound('page');
    syncSettings();
  }

  const controls = [];
  /** Construit le panneau Réglages à partir de SCHEMA. */
  function renderSettings() {
    const host = $('setBody');
    host.textContent = '';
    controls.length = 0;
    for (const [title, items] of SCHEMA) {
      const sec = el('section');
      sec.dataset.sec = title;
      sec.append(el('h3', '', t(title)));
      if (title === 'set.lamp') sec.append(el('p', 'hint', t('set.lamp.note')));
      for (const it of items) {
        const label = t(it.label || 'set.' + it.k);
        if (it.type === 'range') {
          const row = el('label', 'row range');
          const head = el('div', 'lab');
          const out = el('output');
          head.append(el('span', '', label), out);
          const input = el('input');
          input.type = 'range'; input.min = it.min; input.max = it.max; input.step = it.step;
          input.addEventListener('input', () => setSetting(it.k, Number(input.value)));
          row.append(head, input);
          if (it.ticks) { const tk = el('div', 'ticks'); for (const key of it.ticks) tk.append(el('span', '', t(key))); row.append(tk); }
          sec.append(row);
          controls.push(() => { const v = Number(getSetting(it.k)); input.value = v; out.textContent = it.fmt ? it.fmt(v) : ''; });
        } else if (it.type === 'toggle') {
          const row = el('label', 'row toggle');
          const lab = el('span', 'lab');
          lab.append(el('span', '', label));
          if (it.hint) lab.append(el('small', '', t(it.hint)));
          const input = el('input', 'sw');
          input.type = 'checkbox';
          input.addEventListener('change', () => setSetting(it.k, input.checked));
          row.append(lab, input);
          sec.append(row);
          controls.push(() => { input.checked = !!getSetting(it.k); if (it.k === 'shift') input.disabled = !book.source; });
        } else {
          const row = el('div', 'row');
          row.append(el('div', 'lab', label));
          const seg = el('div', 'seg');
          const btns = it.options.map(([value, key]) => {
            const b = el('button', '', it.raw ? key : t(key));
            b.type = 'button';
            b.addEventListener('click', () => setSetting(it.k, value));
            seg.append(b);
            return [b, value];
          });
          row.append(seg);
          sec.append(row);
          controls.push(() => { const v = getSetting(it.k); for (const [b, value] of btns) b.setAttribute('aria-pressed', String(v === value)); });
        }
      }
      host.append(sec);
    }
    syncSettings();
  }
  /** Remet chaque contrôle du panneau à la valeur actuelle de son réglage. */
  function syncSettings() {
    for (const fn of controls) fn();
    const lamp = document.querySelector('#setBody section[data-sec="set.lamp"]');
    if (lamp) lamp.classList.toggle('idle', prefs.theme !== 'night');
  }
  function openSettings() { closeLibrary(); body.classList.add('set-open'); $('settings').setAttribute('aria-hidden', 'false'); syncSettings(); }
  function closeSettings() { body.classList.remove('set-open'); $('settings').setAttribute('aria-hidden', 'true'); }

  /* ---------- Barres de lecture : elles se cachent pendant la lecture et réapparaissent quand la souris
     s'approche du haut ou du bas de la fenêtre ---------- */
  let hudTimer = 0;
  function showHud(ms) {
    body.classList.add('hud');
    clearTimeout(hudTimer);
    if (ms) hudTimer = setTimeout(() => { if (!document.querySelector('#topbar:hover, #bottombar:hover, #topbar:focus-within, #bottombar:focus-within')) body.classList.remove('hud'); else showHud(1500); }, ms);
  }
  window.addEventListener('pointermove', (e) => {
    book.setPointer(e.clientX, e.clientY);
    if (body.dataset.view !== 'reading' || e.pointerType === 'touch') return;
    if (e.clientY < 76 || e.clientY > window.innerHeight - 96) showHud(1800);
  });

  /* ---------- Souris / doigt ----------
     • clic sur une page : la tourne (à la hauteur du clic) ;
     • appui + glisser sur une page : la prend à la main (simulation physique dans book3d.js) ;
     • appui + glisser quand on est zoomé : déplace la vue ;
     • sur le bureau, clic sur le livre fermé : l'ouvre.
     Un geste ne devient un « glisser » qu'au-delà de 6 pixels, sinon c'est un clic. */
  let ptr = null;
  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    ptr = { id: e.pointerId, x0: e.clientX, y0: e.clientY, lx: e.clientX, ly: e.clientY, hit: book.hit(e.clientX, e.clientY), mode: null, view: body.dataset.view };
    try { stage.setPointerCapture(e.pointerId); } catch (_) { /* la capture est un simple confort */ }
  });
  stage.addEventListener('pointermove', (e) => {
    const view = body.dataset.view;
    if (!ptr) {
      const zoomed = view === 'reading' && book.zoom > 1.05;
      stage.classList.toggle('zoomed', zoomed);
      stage.classList.toggle('over-book', !zoomed && book.hit(e.clientX, e.clientY).inside);
      return;
    }
    if (e.pointerId !== ptr.id || ptr.view !== 'reading') return;
    if (!ptr.mode && Math.hypot(e.clientX - ptr.x0, e.clientY - ptr.y0) > 6) {
      if (book.zoom > 1.05) { ptr.mode = 'pan'; stage.classList.add('moving'); }
      else if (ptr.hit.inside && book.grab(ptr.hit.x, ptr.hit.z)) { ptr.mode = 'pull'; stage.classList.add('pulling'); }
      else ptr.mode = 'none';
    }
    if (ptr.mode === 'pan') book.panBy(e.clientX - ptr.lx, e.clientY - ptr.ly);
    if (ptr.mode === 'pull') book.dragAt(e.clientX, e.clientY);
    ptr.lx = e.clientX;
    ptr.ly = e.clientY;
  });
  function endPointer(e) {
    if (!ptr || e.pointerId !== ptr.id) return;
    const p = ptr;
    ptr = null;
    stage.classList.remove('moving', 'pulling');
    if (p.mode === 'pull') return book.release();
    if (p.mode || e.type === 'pointercancel') return;
    if (body.classList.contains('set-open')) return closeSettings();
    if (p.view === 'home') { if (p.hit.inside) { clearTimeout(placeBook.timer); book.open(); } return; }
    if (book.zoom > 1.05) return;
    if (!p.hit.inside) return body.classList.contains('hud') ? body.classList.remove('hud') : showHud(3000);
    const twist = 0.3 * Math.max(-1, Math.min(1, p.hit.z * 2));
    if (p.hit.x > 0) book.next(twist); else book.prev(twist);
  }
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);

  // Molette : zoom vers le pointeur, ou tourner les pages selon le réglage (Ctrl + molette zoome toujours).
  let wheelAcc = 0, wheelAt = 0;
  stage.addEventListener('wheel', (e) => {
    if (body.dataset.view !== 'reading') return;
    e.preventDefault();
    const step = e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY;
    if (prefs.wheel === 'turn' && !e.ctrlKey && book.zoom <= 1.05) {
      const now = performance.now();
      if (now - wheelAt > 400) wheelAcc = 0;
      wheelAcc += step;
      if (Math.abs(wheelAcc) >= 60 && now - wheelAt > 140) {
        if (wheelAcc > 0) book.next(); else book.prev();
        wheelAcc = 0;
        wheelAt = now;
      }
      return;
    }
    book.zoomBy(Math.exp(-step * (e.ctrlKey ? 0.01 : 0.0016)), e.clientX, e.clientY);
    stage.classList.toggle('zoomed', book.zoom > 1.05);
    stage.classList.remove('over-book');
  }, { passive: false });

  /* ---------- Clavier ----------
     Flèches : pages dans le sens de lecture (inversées pour un manga) · Espace / Entrée : page suivante
     Début / Fin : première / dernière page · 0 : annuler le zoom · F : plein écran
     Échap : ferme un panneau, annule le zoom, ou referme le livre */
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    const typing = e.target instanceof HTMLInputElement && e.target.type !== 'range' && e.target.type !== 'checkbox';
    if (k === 'Escape') {
      if (body.classList.contains('set-open')) closeSettings();
      else if (body.classList.contains('lib-open')) closeLibrary();
      else if (body.dataset.view === 'reading') { if (book.zoom > 1.05) book.resetZoom(); else book.close(); }
      else return;
      return e.preventDefault();
    }
    if (typing || body.classList.contains('lib-open')) return;
    const inPanel = e.target instanceof HTMLElement && !!e.target.closest('#settings');
    if (body.dataset.view === 'reading') {
      const rtl = book.rtl;
      if (inPanel) return;
      if (k === 'ArrowRight') { if (rtl) book.prev(); else book.next(); }
      else if (k === 'ArrowLeft') { if (rtl) book.next(); else book.prev(); }
      else if (k === ' ' && e.shiftKey) book.prev();
      else if (k === ' ' || k === 'PageDown' || k === 'ArrowDown' || k === 'Enter') book.next();
      else if (k === 'PageUp' || k === 'ArrowUp' || k === 'Backspace') book.prev();
      else if (k === 'Home') book.goTo(1);
      else if (k === 'End') book.goTo(book.info().max);
      else if (k === '0') book.resetZoom();
      else if (k === 'f' || k === 'F') toggleFull();
      else return;
      e.preventDefault();
    } else if (!inPanel && current && (k === 'Enter' || k === ' ') && !(e.target instanceof HTMLButtonElement)) {
      clearTimeout(placeBook.timer);
      book.open();
      e.preventDefault();
    }
  });

  /* ---------- Boutons ---------- */
  function toggleFull() { invoke('toggle_fullscreen').catch(() => {}); }
  $('addFirst').addEventListener('click', pickFiles);
  $('sample').addEventListener('click', openSample);
  $('resume').addEventListener('click', () => { clearTimeout(placeBook.timer); book.open(); });
  $('openLib').addEventListener('click', openLibrary);
  $('closeLib').addEventListener('click', closeLibrary);
  $('library').addEventListener('click', (e) => { if (e.target === $('library')) closeLibrary(); });
  $('addFiles').addEventListener('click', pickFiles);
  $('addFolder').addEventListener('click', pickFolder);
  $('rescan').addEventListener('click', () => scanLinkedFolder(false));
  $('unlink').addEventListener('click', () => { prefs.folder = null; savePrefs(); renderGrid(); });
  $('libSearch').addEventListener('input', renderGrid);
  document.querySelectorAll('#libSort button').forEach((b) => b.addEventListener('click', () => { prefs.sort = b.dataset.v; savePrefs(); renderGrid(); }));
  document.querySelectorAll('#libView button').forEach((b) => b.addEventListener('click', () => {
    prefs.libView = b.dataset.v;
    if (prefs.libView === 'shelf') prefs.sort = 'title'; // sur une étagère, les séries restent groupées
    savePrefs();
    renderGrid();
  }));
  $('closeBook').addEventListener('click', () => book.close());
  $('theme').addEventListener('click', () => setSetting('theme', prefs.theme === 'day' ? 'night' : 'day'));
  $('openSettings').addEventListener('click', () => (body.classList.contains('set-open') ? closeSettings() : openSettings()));
  $('closeSettings').addEventListener('click', closeSettings);
  $('reset').addEventListener('click', () => {
    const keep = { lang: prefs.lang, folder: prefs.folder, lastKey: prefs.lastKey, sort: prefs.sort };
    Object.assign(prefs, DEFAULTS, keep);
    savePrefs();
    applyPrefs();
    syncSettings();
  });
  $('full').addEventListener('click', toggleFull);
  $('scrub').addEventListener('input', (e) => { book.goTo(Number(e.target.value)); showHud(2500); });
  $('scrub').addEventListener('change', (e) => e.target.blur());

  /* ---------- Glisser-déposer des fichiers sur la fenêtre (Tauri donne leurs vrais chemins) ---------- */
  F.TAURI.event.listen('tauri://drag-enter', () => body.classList.add('dropping'));
  F.TAURI.event.listen('tauri://drag-leave', () => body.classList.remove('dropping'));
  F.TAURI.event.listen('tauri://drag-drop', (e) => {
    body.classList.remove('dropping');
    const paths = (e.payload && e.payload.paths) || [];
    if (paths.length) takePaths(paths);
  });

  window.addEventListener('beforeunload', () => { if (current) saveProgress(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && current) saveProgress(); });

  /* ---------- Démarrage ---------- */
  applyLang();
  renderSettings();
  applyPrefs();
  updateResume();

  // Un livre transmis par le système (« Ouvrir avec », double-clic, ligne de commande).
  async function openPath(path) {
    const st = await native.stat(path);
    if (!st) return toast(t('lib.missing'));
    const recs = await addBooks([st], true);
    if (recs[0]) openRecord(recs[0]);
  }

  (async () => {
    shelf = (await db.all()) || [];
    renderGrid();
    makeCovers();
    let handed = false;
    native.onOpen((p) => { handed = true; openPath(p); });
    const smoke = await invoke('smoke_config').catch(() => null);
    const pending = await native.takePending().catch(() => null);
    if (pending) { handed = true; await openPath(pending); }
    scanLinkedFolder(true);
    if (smoke && smoke.idle) { await new Promise((r) => setTimeout(r, smoke.idle * 1000)); return invoke('smoke_report', { report: { idle: smoke.idle, state: book.state } }); }
    if (smoke && smoke.library) return runLibrarySmoke(smoke.library);
    if (smoke) return runSmoke(!!pending);
    const q = new URLSearchParams(location.search);
    if (q.has('sample')) return openSample();
    // Le dernier livre lu attend sur le bureau, fermé, à la page où on l'a laissé.
    await new Promise((r) => setTimeout(r, 150));
    const last = !handed && prefs.lastKey && shelf.find((r) => r.key === prefs.lastKey);
    if (last && !current) {
      try {
        const path = await inputFor(last, false);
        if (path && !current && !handed) await placeBook(await F.openPath(path), last, false);
      } catch (_) { /* le bureau reste simplement vide */ }
    }
  })();

  /* ---------- Auto-test de la bibliothèque (IMMERSIVE_SMOKE_LIBRARY=<dossier de livres>) ---------- */
  async function runLibrarySmoke(dir) {
    const errors = [];
    window.addEventListener('error', (e) => errors.push(String(e.message)));
    window.addEventListener('unhandledrejection', (e) => errors.push('unhandled: ' + String(e.reason)));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const report = { errors };
    try {
      const t0 = performance.now();
      prefs.folder = dir;
      savePrefs();
      await scanLinkedFolder(true);
      report.scanMs = Math.round(performance.now() - t0);
      report.books = shelf.length;
      openLibrary();
      const t1 = performance.now();
      while ((coverJob || shelf.some((r) => !r.thumb && !coverFailed.has(r.key))) && performance.now() - t1 < 60000) await wait(50);
      report.coversMs = Math.round(performance.now() - t1);
      report.covers = shelf.filter((r) => r.thumb).length;
      report.coverFailed = [...coverFailed];
      await wait(1500);                                                     // capture : vue couvertures
      document.querySelector('#libView button[data-v="shelf"]').click();
      await wait(2500);                                                     // capture : vue étagère
      report.spines = document.querySelectorAll('#grid li.spine').length;
      const first = document.querySelector('#grid li .open');
      report.shelfDom = { gridClass: $('grid').className, firstLi: first && first.parentElement.className, openBox: first && [first.offsetWidth, first.offsetHeight], art: !!document.querySelector('#grid li .art'), meta: !!document.querySelector('#grid li .meta') };
      $('libSearch').value = 'tome 0';
      renderGrid();
      report.searchHits = document.querySelectorAll('#grid li').length;
      $('libSearch').value = '';
      document.querySelector('#libView button[data-v="grid"]').click();
      document.querySelector('#grid li .open').click();                    // ouvrir le premier livre
      const t2 = performance.now();
      while (book.state !== 'open' && performance.now() - t2 < 10000) await wait(50);
      report.opened = { state: book.state, title: book.source && book.source.title, ms: Math.round(performance.now() - t2) };
      book.next();
      await wait(1500);
      await saveProgress();
      report.saved = (await db.all()).find((r) => current && r.key === current.key) || null;
    } catch (err) {
      errors.push(String((err && err.stack) || err));
    }
    await invoke('smoke_report', { report });
  }

  /* ---------- Auto-test (IMMERSIVE_SMOKE=<dossier>) ----------
     Ouvre le livre passé en ligne de commande (sinon le livre d'exemple), tourne des pages, saute au
     milieu, revient, et mesure la fluidité. Le rapport est écrit par Rust dans <dossier>/result.json. */
  async function runSmoke(hasBook) {
    const errors = [];
    const origError = console.error;
    console.error = (...a) => { errors.push(a.map(String).join(' ')); origError.apply(console, a); };
    window.addEventListener('error', (e) => errors.push(String(e.message)));
    window.addEventListener('unhandledrejection', (e) => errors.push('unhandled: ' + String(e.reason)));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (fn, ms) => { const t0 = performance.now(); while (!fn() && performance.now() - t0 < ms) await wait(50); return fn(); };
    const report = { errors };
    try {
      const gl = book.renderer.getContext();
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      report.webgl = { version: gl.getParameter(gl.VERSION), renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) };
      if (!hasBook) await openSample();
      if (!(await until(() => book.state === 'open', 12000))) throw new Error('book did not open (state ' + book.state + ')');
      await wait(1200);
      // Mesure : images par seconde (requestAnimationFrame) et temps de calcul de chaque image.
      const frames = [];
      let rafOn = true, last = performance.now();
      (function tick(now) { if (!rafOn) return; frames.push(now - last); last = now; requestAnimationFrame(tick); })(last);
      book.perf = { frames: 0, ms: 0, max: 0 };
      const t0 = performance.now();
      for (let i = 0; i < 8; i++) { book.next(); await wait(300); }     // tours de page rapprochés
      await wait(2600);
      const turnMs = performance.now() - t0;
      const mid = Math.round(book.info().max / 2);
      book.goTo(mid); await wait(2200);                                 // une liasse de pages d'un coup
      book.prev(); await wait(1600);
      rafOn = false;
      const busy = frames.slice(2).filter((d) => d < 1000);
      const sorted = busy.slice().sort((a, b) => a - b);
      report.turns = {
        fps: Math.round((busy.length / busy.reduce((a, b) => a + b, 0)) * 1000),
        frameP50: +sorted[Math.floor(sorted.length * 0.5)].toFixed(2),
        frameP95: +sorted[Math.floor(sorted.length * 0.95)].toFixed(2),
        longFrames: busy.filter((d) => d > 34).length,
        frames: busy.length,
        cpuPerFrameMs: +(book.perf.ms / Math.max(1, book.perf.frames)).toFixed(2),
        cpuMaxFrameMs: +book.perf.max.toFixed(2),
        turnPhaseMs: Math.round(turnMs),
      };
      // Zoom : les pages visibles doivent passer en haute définition, puis être libérées au dézoom.
      const W0 = window.innerWidth, H0 = window.innerHeight;
      book.zoomBy(2.4, W0 * 0.6, H0 * 0.5);
      await until(() => [...book.tex.hiMap.values()].filter((e) => e.state === 'ready').length >= 2, 4000);
      report.zoom = { level: +book.zoom.toFixed(2), hiReady: [...book.tex.hiMap].filter(([, e]) => e.state === 'ready').map(([k]) => k), hiHeight: book.tex.hiH };
      await wait(600);
      book.resetZoom();
      await wait(900);
      report.zoom.hiAfterReset = book.tex.hiMap.size;
      // Page prise à la main : saisie sur la page de droite (côté « suivant »), tirée par-dessus le dos, lâchée.
      const before = book.info().pos;
      const grabbed = book.grab(book.W * 0.85, 0.1);
      const steps = 24;
      for (let i = 0; i <= steps; i++) {
        const k = i / steps;
        const x = book.rtl ? W0 * (0.25 + 0.5 * k) : W0 * (0.75 - 0.5 * k);   // un manga est vu dans un miroir
        book.dragAt(x, H0 * (0.5 - 0.15 * Math.sin(Math.PI * k)));
        await wait(25);
      }
      book.release();
      await until(() => book.flights.length === 0, 5000);
      report.pull = { grabbed, before, after: book.info().pos };
      // Nuit : la veilleuse remplace le soleil.
      setSetting('theme', 'night');
      await wait(1800);
      report.night = { theme: prefs.theme, lamp: +book.lamp.intensity.toFixed(2), sunShadow: book.sun.castShadow, lampShadow: book.lamp.castShadow };
      setSetting('theme', 'day');
      await wait(400);
      const tex = book.tex;
      report.pages = { loads: tex.stats.loads, avgLoadMs: +(tex.stats.ms / Math.max(1, tex.stats.loads)).toFixed(1), height: tex.h, mbTransferred: Math.round((tex.stats.bytes || 0) / 1048576), cached: [...tex.map].map(([k, v]) => k + ':' + v.state).join(' ') };
      report.app = { kind: book.source.kind, title: book.source.title, pageCount: book.source.pageCount, where: $('where').textContent, view: body.dataset.view, state: book.state, physicsIntact: F.phys.intact() };
      book.close();
      await until(() => book.state === 'closed', 6000);
      report.app.after = book.state;
      report.library = shelf.length;
    } catch (err) {
      errors.push(String((err && err.stack) || err));
    }
    await invoke('smoke_report', { report });
  }

  // Exposés pour le débogage dans la console (et pour le test automatique).
  F.book = book;
  F.prefs = prefs;
  F.setSetting = setSetting;
};
