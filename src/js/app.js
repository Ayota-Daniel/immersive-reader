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
    sort: 'recent', libTab: 'all', libMode: 'covers', folder: null, lastKey: null,   // tri, onglet et vue de la bibliothèque, dossier suivi, dernier livre lu
  };
  const prefs = Object.assign({}, DEFAULTS, store.get('prefs', {}));
  const savePrefs = () => { store.set('prefs', prefs); syncLibMode(); };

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
    syncLibMode();
  }
  /** Le bouton de la barre du haut montre la vue choisie pour la bibliothèque (pièce ou couvertures). */
  function syncLibMode() {
    const mode = prefs.libMode === 'room' ? 'room' : 'covers';
    body.dataset.libmode = mode;
    const b = document.getElementById('libView');
    if (b) { b.title = t('top.view.' + mode); b.setAttribute('aria-label', b.title); }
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
  let roomReady = Promise.resolve();   // chargement de la pièce 3D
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
    if (!current || !book.source) { if (F.room && F.room.ready) F.room.setNote(null); return; }
    const page = book.currentPage();
    const r = $('resume');
    r.querySelector('.k').textContent = t(page > 1 ? 'resume.k' : 'resume.new');
    r.querySelector('.t').textContent = book.source.title;
    const ch = chapterOf(current.meta, page);
    r.querySelector('.m').textContent = ch >= 0 ? t('resume.chapter', { c: ch + 1, a: page + 1 }) : t('resume.page', { a: page + 1, b: book.source.pageCount });
    if (F.room && F.room.ready) {
      F.room.setNote({
        kicker: t(page > 1 ? 'note.k' : 'note.new'),
        title: current.sample ? book.source.title : describe(current).caption,
        line: ch >= 0 ? t('resume.chapter', { c: ch + 1, a: page + 1 }) : t('resume.page', { a: page + 1, b: book.source.pageCount }),
      });
    }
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
      rtl: saved ? saved.rtl : rec.sample ? false : rec.meta && typeof rec.meta.rtl === 'boolean' ? rec.meta.rtl : prefs.rtl,
      shift: saved ? saved.shift : false,
      page: saved ? saved.page : 0,
    });
    $('title').textContent = rec.sample ? source.title : describe(rec).caption;
    if (!rec.sample) { prefs.lastKey = rec.key; savePrefs(); }
    setView('home');
    updateResume();
    closeLibrary();
    scheduleSave();
    clearTimeout(placeBook.timer);
    const travel = F.room && F.room.view > 0 ? F.room.view * 1600 + 500 : 850;   // revenir de l'étagère d'abord
    if (autoOpen) placeBook.timer = setTimeout(() => { if (current === rec && book.state === 'closed') book.open(); }, travel);
  }

  /* ---------- Bibliothèque ---------- */
  let shelf = [];              // toutes les fiches de livres
  const keyOf = (name, size) => name + '|' + size;
  const titleOf = (name) => name.replace(/\.(pdf|cbz|zip|cbr|rar)$/i, '');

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
      if (!/\.(pdf|cbz|zip|cbr|rar)$/i.test(it.name)) continue;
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
    syncRoom();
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
        const rec = shelf.find((r) => (!r.thumb || !r.meta) && !coverFailed.has(r.key));
        if (!rec) break;
        try {
          if (!rec.path) throw new Error('unreachable');
          if (!rec.thumb) {
            // Rust ouvre le livre, réduit la première page et l'enregistre en JPEG ; il lit aussi ses
            // informations (série, résumé, chapitres). La fiche est mise à jour par Rust.
            const c = await invoke('make_cover', { key: rec.key, path: rec.path });
            rec.thumb = c.thumb;
            rec.pages = rec.pages || c.pages;
            rec.meta = c.meta;
          } else rec.meta = await invoke('book_meta', { key: rec.key, path: rec.path });
          const card = document.querySelector('#grid li[data-key="' + CSS.escape(rec.key) + '"]');
          if (card) paintCard(card, rec);
          if (rec.key === selKey) renderDetail();
          if (current === rec) updateResume();
          if (F.room) F.room.refresh(rec);
        } catch (err) {
          coverFailed.add(rec.key);
          if (err && err.message !== 'unreachable') console.warn('cover', rec.name, err);
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      coverJob = false;
    })();
  }

  /** Devine la série et le numéro de tome à partir du nom (« Berserk Tome 03 » → Berserk, 3). */
  function seriesOf(rec) {
    const title = (rec.title || rec.name || '').replace(/^\s*[\[(][^\])]*[\])]\s*/, ''); // retire un préfixe [groupe] en tête
    const m = /^(.*?)[\s._-]*(?:tome|volume|vol\.?|t|v|#)?[\s._-]*0*(\d{1,3})\s*$/i.exec(title);
    return m && m[1].trim() ? { name: m[1].trim(), vol: m[2] } : { name: title, vol: '' };
  }
  /* État de lecture d'un livre : à lire, en cours, terminé — ou mis de côté par le lecteur (en pause, abandonné). */
  const isDone = (r) => r.pages > 0 && r.last > 0 && r.page >= r.pages - 2;
  const isStarted = (r) => r.last > 0 && r.page > 0;
  function tabOf(r) {
    if (r.status === 'hold' || r.status === 'dropped') return r.status;
    return isDone(r) ? 'done' : isStarted(r) ? 'reading' : 'new';
  }
  const percentOf = (r) => (isDone(r) ? 100 : isStarted(r) && r.pages ? Math.round((100 * (r.page + 1)) / r.pages) : 0);
  /** Chapitre (à partir de 0) de la page p, ou -1 si le livre n'est pas découpé en chapitres. */
  function chapterOf(meta, p) {
    const ch = meta && meta.chapters;
    if (!ch || ch.length < 2) return -1;
    let i = 0;
    while (i + 1 < ch.length && ch[i + 1] <= p) i++;
    return i;
  }
  /** Ce qu'on affiche d'un livre : titre principal, sous-titre (tome · auteur · année), genres. */
  function describe(rec) {
    const m = rec.meta || {};
    const s = seriesOf(rec);
    let title = m.series || m.title || s.name;
    let sub = '';
    const colon = title.indexOf(': ');
    if (!m.series && colon > 0 && title.length > 40) { sub = title.slice(colon + 2); title = title.slice(0, colon); }
    const vol = m.number || (m.series || m.title ? '' : s.vol);
    const bits = [vol ? t('detail.vol', { n: vol }) : '', m.series && m.title ? m.title : sub, m.writer, m.year ? String(m.year) : ''].filter(Boolean);
    const kind = /\.pdf$/i.test(rec.name || '') ? 'PDF' : /\.(cbr|rar)$/i.test(rec.name || '') ? 'CBR' : 'CBZ';
    const tags = m.genres && m.genres.length ? m.genres : [kind, rec.pages ? t('lib.pages', { n: rec.pages }) : ''].filter(Boolean);
    return { title, vol, caption: vol ? title + ' · ' + vol : title, sub: bits.join(' · '), tags, summary: m.summary || '' };
  }
  const searchText = (rec) => { const m = rec.meta || {}; return [rec.title, rec.name, m.series, m.title, m.writer, (m.genres || []).join(' ')].join(' ').toLowerCase(); };

  let selKey = null;   // livre dont la fiche est affichée à droite
  const narrow = window.matchMedia('(max-width: 719px)');   // fiche en volet glissant (voir style.css)
  /** Remplit une couverture de la grille. */
  function paintCard(li, rec) {
    const d = describe(rec);
    const cover = li.querySelector('.cover');
    cover.style.backgroundImage = coverUrl(rec);
    cover.classList.toggle('blank', !rec.thumb);
    cover.textContent = rec.thumb ? '' : d.caption;
    li.querySelector('.cap').textContent = d.caption;
    li.querySelector('.open').title = rec.title || rec.name;
    const pct = percentOf(rec);
    const prog = li.querySelector('.prog');
    prog.classList.toggle('none', !pct);
    prog.firstChild.style.width = pct + '%';
    li.classList.toggle('sel', rec.key === selKey);
  }

  /** La fiche du livre choisi (panneau de droite). */
  function renderDetail() {
    const box = $('detail');
    const rec = shelf.find((r) => r.key === selKey);
    box.classList.toggle('empty', !rec);
    if (!rec) return;
    const d = describe(rec);
    const cover = box.querySelector('.d-cover');
    cover.style.backgroundImage = coverUrl(rec);
    cover.classList.toggle('blank', !rec.thumb);
    cover.textContent = rec.thumb ? '' : d.caption;
    box.querySelector('.d-title').textContent = d.title;
    box.querySelector('.d-sub').textContent = d.sub;
    const ch = rec.meta && rec.meta.chapters;
    const started = isStarted(rec) || isDone(rec);
    box.querySelector('.d-where').textContent = ch && ch.length >= 2
      ? t('detail.chapters', { a: isDone(rec) ? ch.length : started ? chapterOf(rec.meta, rec.page) + 1 : 0, b: ch.length })
      : t('detail.pages', { a: isDone(rec) ? rec.pages : started ? rec.page + 1 : 0, b: rec.pages || '?' });
    const pct = percentOf(rec);
    box.querySelector('.d-pct').textContent = pct + ' %';
    box.querySelector('.d-bar i').style.width = pct + '%';
    box.querySelector('.d-summary').textContent = d.summary;
    const tags = box.querySelector('.d-tags');
    tags.textContent = '';
    for (const g of d.tags) tags.append(el('span', '', g));
    box.querySelector('.d-open').textContent = isStarted(rec) && !isDone(rec) ? t('detail.resume') + ' · p. ' + (rec.page + 1) : t('detail.read');
    box.querySelector('.d-hold').setAttribute('aria-pressed', String(rec.status === 'hold'));
    box.querySelector('.d-drop').setAttribute('aria-pressed', String(rec.status === 'dropped'));
  }
  function select(key, scroll) {
    selKey = key;
    for (const li of $('grid').children) li.classList.toggle('sel', li.dataset.key === key);
    renderDetail();
    if (scroll) { const li = $('grid').querySelector('li[data-key="' + CSS.escape(key) + '"]'); if (li) li.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  }

  const byTitle = (a, b) => { const x = seriesOf(a), y = seriesOf(b); return collator.compare(x.name, y.name) || Number(x.vol) - Number(y.vol) || collator.compare(a.name, b.name); };

  /* ---------- La bibliothèque « pièce » : l'étagère en 3D ---------- */
  /** Range les livres de la bibliothèque sur l'étagère (séries groupées, par titre). */
  function syncRoom() {
    if (F.room && F.room.ready) F.room.setBooks(shelf.slice().sort(byTitle), (r) => { const d = describe(r); return { title: d.title, vol: d.vol }; });
  }
  const inShelf = () => body.classList.contains('shelf');
  function enterShelf() {
    if (!F.room || !F.room.ready) return false;
    closeSettings();
    closeLibrary();
    if (book.state === 'open' || book.state === 'opening') book.close();
    body.classList.add('shelf');
    $('roomUi').setAttribute('aria-hidden', 'false');
    F.room.toShelf();
    return true;
  }
  function leaveShelf() {
    if (!inShelf()) return;
    body.classList.remove('shelf');
    $('roomUi').setAttribute('aria-hidden', 'true');
    $('shelfCard').hidden = true;
    F.room.toDesk();
  }
  /** La carte de papier du livre sorti : remplie, puis suivie à l'écran tant qu'elle est visible. */
  function showShelfCard(rec) {
    const card = $('shelfCard');
    if (!rec) { card.hidden = true; return; }
    const d = describe(rec);
    card.querySelector('.t').textContent = d.caption;
    const ch = chapterOf(rec.meta, rec.page);
    const started = isStarted(rec) || isDone(rec);
    card.querySelector('.m').textContent = !started ? (rec.pages ? t('lib.pages', { n: rec.pages }) : t('lib.unread'))
      : isDone(rec) ? t('lib.done') : ch >= 0 ? t('resume.chapter', { c: ch + 1, a: rec.page + 1 }) : t('resume.page', { a: rec.page + 1, b: rec.pages });
    card.querySelector('.bar i').style.width = percentOf(rec) + '%';
    card.hidden = true;
    card.dataset.key = rec.key;
    (function follow() {
      if (!inShelf() || card.dataset.key !== rec.key || !F.room.selected) { card.hidden = true; return; }
      const a = F.room.cardAnchor();
      if (a) {
        const w = card.offsetWidth || 250;
        const x = Math.min(a.x, window.innerWidth - w - 20);
        card.style.setProperty('--x', Math.round(x) + 'px');
        card.style.setProperty('--y', Math.round(Math.max(140, Math.min(window.innerHeight - 140, a.y))) + 'px');
        card.hidden = false;
      }
      requestAnimationFrame(follow);
    })();
  }

  /** Livres affichés : onglet, recherche, tri. */
  function visibleBooks() {
    const q = $('libSearch').value.trim().toLowerCase();
    const tab = prefs.libTab;
    const list = shelf.filter((r) => (tab === 'all' || tabOf(r) === tab) && (!q || searchText(r).includes(q)));
    if (prefs.sort === 'title') list.sort(byTitle);
    else if (prefs.sort === 'added') list.sort((a, b) => (b.added || 0) - (a.added || 0));
    else if (prefs.sort === 'progress') list.sort((a, b) => percentOf(b) * (isDone(b) ? 0 : 1) - percentOf(a) * (isDone(a) ? 0 : 1) || (b.last || 0) - (a.last || 0));
    else list.sort((a, b) => (b.last || 0) - (a.last || 0) || (b.added || 0) - (a.added || 0));
    return list;
  }

  /** Affiche la collection. */
  function renderGrid() {
    const list = visibleBooks();
    if (!list.some((r) => r.key === selKey)) selKey = (list.find((r) => r.key === prefs.lastKey) || list[0] || {}).key || null;
    const grid = $('grid');
    grid.textContent = '';
    const frag = document.createDocumentFragment();
    for (const rec of list) {
      const li = el('li');
      li.dataset.key = rec.key;
      const open = el('button', 'open');
      open.type = 'button';
      const prog = el('span', 'prog');
      prog.append(el('i'));
      open.append(el('span', 'cover'), el('span', 'cap'), prog);
      open.addEventListener('click', () => { select(rec.key); if (narrow.matches) openSheet(); });
      open.addEventListener('focus', () => { if (selKey !== rec.key) select(rec.key); });
      open.addEventListener('dblclick', () => openRecord(rec));
      li.append(open);
      paintCard(li, rec);
      frag.append(li);
    }
    grid.append(frag);
    renderDetail();
    $('libCount').textContent = shelf.length ? t(shelf.length === 1 ? 'lib.count1' : 'lib.count', { n: shelf.length }) : '';
    $('libEmpty').textContent = shelf.length ? (list.length ? '' : t('lib.none')) : t('lib.empty');
    $('libFolder').hidden = !prefs.folder;
    $('libFolderPath').textContent = prefs.folder ? t('lib.folder', { p: prefs.folder }) : '';
    $('libSort').value = prefs.sort;
    document.querySelectorAll('#libTabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.v === prefs.libTab)));
    document.querySelectorAll('#libMode button').forEach((b) => { b.setAttribute('aria-pressed', String(b.dataset.v === 'covers')); if (b.dataset.v === 'room') b.disabled = !(F.room && F.room.ready); });
  }
  /** Retire un livre de la bibliothèque (le fichier, lui, n'est pas touché). */
  async function forget(rec) {
    shelf = shelf.filter((r) => r !== rec);
    await db.del(rec.key);
    if (selKey === rec.key) { selKey = null; $('library').classList.remove('sheet'); }
    renderGrid();
    syncRoom();
  }
  function setStatus(rec, status) {
    rec.status = rec.status === status ? '' : status;
    db.put(rec);
    renderGrid();
  }

  /** Ouvre un livre de la bibliothèque. */
  async function openRecord(rec) {
    body.classList.add('busy');
    try {
      const path = await inputFor(rec, true);
      if (!path) return;
      if (rec.status) { rec.status = ''; db.put(rec); }   // on reprend un livre mis de côté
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
      if (paths.length === 1) toast(t('err.unsupported'));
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

  /** Fondu de la Collection, image par image (voir style.css, #library : pas de transition CSS). */
  function fadeLibrary(show) {
    const el = $('library');
    cancelAnimationFrame(fadeLibrary.raf);
    const from = parseFloat(getComputedStyle(el).opacity) || 0, to = show ? 1 : 0, t0 = performance.now();
    if (show) el.style.visibility = 'visible';
    const step = (now) => {
      const k = Math.min(1, (now - t0) / 450);
      el.style.opacity = String(from + (to - from) * (1 - Math.pow(1 - k, 3)));
      if (k < 1) fadeLibrary.raf = requestAnimationFrame(step);
      else if (!show) el.style.visibility = 'hidden';
    };
    fadeLibrary.raf = requestAnimationFrame(step);
  }
  function openLibrary() { closeSettings(); body.classList.add('lib-open'); fadeLibrary(true); $('library').setAttribute('aria-hidden', 'false'); renderGrid(); setTimeout(() => { const b = $('grid').querySelector('li.sel .open'); if (b) b.focus({ preventScroll: true }); }, 50); }
  /** La bibliothèque « pièce » : l'étagère en 3D (room.js). Tant qu'elle n'est pas chargée, on reste sur les couvertures. */
  function showRoom() {
    if (!F.room || !F.room.ready) return;
    prefs.libMode = 'room';
    savePrefs();
    enterShelf();
  }
  /** Bouton « Bibliothèque » : l'étagère en 3D ou la collection de couvertures, selon le dernier choix. */
  function openShelfOrCovers() {
    if (prefs.libMode === 'room' && enterShelf()) return;
    openLibrary();
  }
  /** Fenêtre étroite : la fiche glisse en volet ; le bouton ✕ reçoit le focus (Échap referme aussi). */
  function openSheet() {
    $('library').classList.add('sheet');
    setTimeout(() => document.querySelector('#detail .d-close').focus({ preventScroll: true }), 60);
  }
  function closeLibrary() {
    $('library').classList.remove('sheet');
    if (body.classList.contains('lib-open')) fadeLibrary(false);
    body.classList.remove('lib-open');
    $('library').setAttribute('aria-hidden', 'true');
  }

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
    if (inShelf()) {
      ptr = { id: e.pointerId, x0: e.clientX, y0: e.clientY, lx: e.clientX, ly: e.clientY, mode: null, view: 'shelf', hit: { inside: false } };
      try { stage.setPointerCapture(e.pointerId); } catch (_) { /* confort */ }
      return;
    }
    ptr = { id: e.pointerId, x0: e.clientX, y0: e.clientY, lx: e.clientX, ly: e.clientY, hit: book.hit(e.clientX, e.clientY), mode: null, view: body.dataset.view };
    try { stage.setPointerCapture(e.pointerId); } catch (_) { /* la capture est un simple confort */ }
  });
  stage.addEventListener('pointermove', (e) => {
    const view = body.dataset.view;
    if (inShelf()) {
      if (ptr && ptr.view === 'shelf' && e.pointerId === ptr.id) {
        // Glisser : longer l'étagère.
        if (!ptr.mode && Math.hypot(e.clientX - ptr.x0, e.clientY - ptr.y0) > 6) { ptr.mode = 'pan'; stage.classList.add('moving'); }
        if (ptr.mode === 'pan') F.room.panBy(-(e.clientX - ptr.lx) * 0.006, (e.clientY - ptr.ly) * 0.006);
        ptr.lx = e.clientX;
        ptr.ly = e.clientY;
        return;
      }
      const b = F.room.view > 0.98 ? F.room.pick(e.clientX, e.clientY) : null;
      F.room.setHover(b);
      stage.classList.toggle('over-book', !!b);
      return;
    }
    if (!ptr) {
      const zoomed = view === 'reading' && book.zoom > 1.05;
      stage.classList.toggle('zoomed', zoomed);
      stage.classList.toggle('over-book', !zoomed && (book.hit(e.clientX, e.clientY).inside || (view === 'home' && !!F.room && F.room.hitNote(e.clientX, e.clientY))));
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
    if (p.view === 'shelf') {
      if (p.mode || e.type === 'pointercancel' || !inShelf() || F.room.view < 0.98) return;
      const b = F.room.pick(e.clientX, e.clientY);
      F.room.select(b && b !== F.room.selected ? b : null);
      return;
    }
    if (p.mode === 'pull') return book.release();
    if (p.mode || e.type === 'pointercancel') return;
    if (body.classList.contains('set-open')) return closeSettings();
    if (p.view === 'home') { if (p.hit.inside || (F.room && F.room.hitNote(e.clientX, e.clientY))) { clearTimeout(placeBook.timer); book.open(); } return; }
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
    if (inShelf()) {
      e.preventDefault();
      const step = e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY;
      F.room.panBy(e.shiftKey ? step * 0.004 : 0, e.shiftKey ? 0 : -step * 0.004);
      return;
    }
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
    if (inShelf() && !body.classList.contains('lib-open') && !body.classList.contains('set-open')) {
      if (k === 'Escape') { if (F.room.selected) F.room.select(null); else leaveShelf(); e.preventDefault(); }
      else if (k === 'Enter' && F.room.selected) { const rec = F.room.selected.rec; leaveShelf(); openRecord(rec); e.preventDefault(); }
      return;
    }
    if (k === 'Escape') {
      if (body.classList.contains('set-open')) closeSettings();
      else if ($('library').classList.contains('sheet')) $('library').classList.remove('sheet');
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
  $('openLib').addEventListener('click', openShelfOrCovers);
  $('crumbHome').addEventListener('click', leaveShelf);
  document.querySelectorAll('#roomMode button').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.v !== 'covers') return;
    prefs.libMode = 'covers';
    savePrefs();
    const sel = F.room.selected;
    if (sel) selKey = sel.rec.key;
    leaveShelf();
    openLibrary();
  }));
  $('shelfCard').querySelector('.go').addEventListener('click', () => { const b = F.room.selected; if (b) { const rec = b.rec; leaveShelf(); openRecord(rec); } });
  $('closeLib').addEventListener('click', closeLibrary);
  document.querySelector('#detail .d-close').addEventListener('click', () => $('library').classList.remove('sheet'));
  // Clic à côté de la fiche (sur le voile, qui appartient à #library) : elle se referme.
  document.querySelector('#library .d-scrim').addEventListener('click', () => $('library').classList.remove('sheet'));
  // La fenêtre s'élargit : plus de volet, la fiche reprend sa colonne.
  narrow.addEventListener('change', () => { if (!narrow.matches) $('library').classList.remove('sheet'); });
  $('libView').addEventListener('click', () => {
    prefs.libMode = prefs.libMode === 'room' ? 'covers' : 'room';
    savePrefs();
    toast(t('view.' + prefs.libMode), 2400);
  });
  $('addFiles').addEventListener('click', pickFiles);
  $('addFolder').addEventListener('click', pickFolder);
  $('rescan').addEventListener('click', () => scanLinkedFolder(false));
  $('unlink').addEventListener('click', () => { prefs.folder = null; savePrefs(); renderGrid(); });
  $('libSearch').addEventListener('input', renderGrid);
  document.querySelectorAll('#libSort button').forEach((b) => b.addEventListener('click', () => { prefs.sort = b.dataset.v; savePrefs(); renderGrid(); }));
  document.querySelectorAll('#libTabs button').forEach((b) => b.addEventListener('click', () => { prefs.libTab = b.dataset.v; savePrefs(); renderGrid(); }));
  $('libSort').addEventListener('change', (e) => { prefs.sort = e.target.value; savePrefs(); renderGrid(); });
  const menu = $('libMenu');
  const toggleMenu = (on) => { menu.hidden = !on; $('libMore').setAttribute('aria-expanded', String(on)); };
  $('libMore').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu(menu.hidden); });
  menu.addEventListener('click', () => toggleMenu(false));
  document.addEventListener('click', (e) => { if (!menu.hidden && !menu.contains(e.target)) toggleMenu(false); });
  const selected = () => shelf.find((r) => r.key === selKey);
  document.querySelector('#detail .d-open').addEventListener('click', () => { const r = selected(); if (r) openRecord(r); });
  document.querySelector('#detail .d-hold').addEventListener('click', () => { const r = selected(); if (r) setStatus(r, 'hold'); });
  document.querySelector('#detail .d-drop').addEventListener('click', () => { const r = selected(); if (r) setStatus(r, 'dropped'); });
  document.querySelector('#detail .d-forget').addEventListener('click', () => { const r = selected(); if (r) forget(r); });
  document.querySelectorAll('#libMode button').forEach((b) => b.addEventListener('click', () => { if (b.dataset.v === 'room') showRoom(); }));
  // Clavier dans la collection : flèches pour choisir, Entrée pour ouvrir.
  $('grid').addEventListener('keydown', (e) => {
    const keys = [...$('grid').children].map((li) => li.dataset.key);
    const i = keys.indexOf(selKey);
    const cols = getComputedStyle($('grid')).gridTemplateColumns.split(' ').length;
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[e.key];
    if (step && i >= 0) {
      const k = keys[Math.max(0, Math.min(keys.length - 1, i + step))];
      select(k, true);
      const b = $('grid').querySelector('li[data-key="' + CSS.escape(k) + '"] .open');
      if (b) b.focus({ preventScroll: true });
      e.preventDefault();
    } else if (e.key === 'Enter' && selected()) { openRecord(selected()); e.preventDefault(); }
  });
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
    await F.ready().catch((e) => console.warn('page server', e));
    shelf = (await db.all()) || [];
    renderGrid();
    makeCovers();
    // La pièce 3D (cuite dans Blender) : chargée en arrière-plan ; sans elle, le bureau simple reste.
    const room = new F.Room(book);
    F.room = room;
    room.onSelect = showShelfCard;
    roomReady = room.load().then(() => {
      body.classList.add('room');
      syncRoom();
      updateResume();
    }).catch((err) => { console.warn('room', err); F.room = null; });
    let handed = false;
    native.onOpen((p) => { handed = true; openPath(p); });
    const smoke = await invoke('smoke_config').catch(() => null);
    const pending = await native.takePending().catch(() => null);
    if (pending) { handed = true; await openPath(pending); }
    scanLinkedFolder(true);
    if (smoke && smoke.idle) { await new Promise((r) => setTimeout(r, smoke.idle * 1000)); return invoke('smoke_report', { report: { idle: smoke.idle, state: book.state } }); }
    if (smoke && smoke.library) return runLibrarySmoke(smoke.library);
    if (smoke && !smoke.script) return runSmoke(!!pending);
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
    if (smoke && smoke.script) runScript(smoke.script);
  })();

  /* ---------- Scénario de développement (IMMERSIVE_SMOKE_SCRIPT=<fichier.js>) ----------
     Le fichier est le corps d'une fonction asynchrone qui reçoit ctx (ci-dessous) ; ce qu'il range
     dans ctx.report est écrit dans <dossier>/result.json, avec les erreurs de la page. */
  async function runScript(code) {
    const errors = [];
    const origError = console.error;
    console.error = (...a) => { errors.push(a.map(String).join(' ')); origError.apply(console, a); };
    window.addEventListener('error', (e) => errors.push(String(e.message)));
    window.addEventListener('unhandledrejection', (e) => errors.push('unhandled: ' + String(e.reason)));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (fn, ms) => { const t0 = performance.now(); while (!fn() && performance.now() - t0 < ms) await wait(50); return fn(); };
    const ctx = {
      F, book, prefs, $, body, errors, report: { errors }, wait, until, invoke, t,
      shot: async (name) => { await wait(250); await invoke('smoke_shot', { name }).catch((e) => errors.push('shot ' + e)); },
      get shelf() { return shelf; }, get current() { return current; },
      openLibrary, closeLibrary, select, renderGrid, openRecord, enterShelf, leaveShelf, inShelf, setSetting, showRoom, takePaths, openShelfOrCovers,
    };
    try { await new Function('ctx', 'return (async () => {\n' + code + '\n})()')(ctx); } catch (err) { errors.push(String((err && err.stack) || err)); }
    await invoke('smoke_report', { report: ctx.report });
  }

  /* ---------- Auto-test de la bibliothèque et de la pièce (IMMERSIVE_SMOKE_LIBRARY=<dossier de livres>) ----------
     Parcourt le dossier, fabrique les couvertures, puis passe par toutes les vues en prenant une
     capture d'écran de chacune (bureau, collection, étagère, livre sorti, lecture, nuit). */
  async function runLibrarySmoke(dir) {
    const errors = [];
    const origError = console.error;
    console.error = (...a) => { errors.push(a.map(String).join(' ')); origError.apply(console, a); };
    window.addEventListener('error', (e) => errors.push(String(e.message)));
    window.addEventListener('unhandledrejection', (e) => errors.push('unhandled: ' + String(e.reason)));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (fn, ms) => { const t0 = performance.now(); while (!fn() && performance.now() - t0 < ms) await wait(50); return fn(); };
    const shot = async (name) => { await wait(250); await invoke('smoke_shot', { name }).catch((e) => errors.push('shot ' + e)); };
    const report = { errors };
    try {
      const t0 = performance.now();
      prefs.folder = dir;
      savePrefs();
      await scanLinkedFolder(true);
      report.scanMs = Math.round(performance.now() - t0);
      report.books = shelf.length;
      const t1 = performance.now();
      while ((coverJob || shelf.some((r) => (!r.thumb || !r.meta) && !coverFailed.has(r.key))) && performance.now() - t1 < 60000) await wait(50);
      report.coversMs = Math.round(performance.now() - t1);
      report.covers = shelf.filter((r) => r.thumb).length;
      report.meta = shelf.filter((r) => r.meta).length;
      report.coverFailed = [...coverFailed];
      await roomReady;
      report.room = !!(F.room && F.room.ready);
      if (report.room) report.roomBooks = F.room.books.length;
      // 1. Le bureau : un livre (avec fiche ComicInfo et chapitres) attend, fermé, à côté de sa carte.
      const rich = shelf.find((r) => r.meta && r.meta.chapters && r.meta.chapters.length > 1) || shelf[0];
      rich.page = 3; rich.last = Date.now(); rich.pages = rich.pages || 6;
      store.set('book:' + rich.key, { page: 3, rtl: true, shift: false });
      await placeBook(await F.openPath(rich.path), rich, false);
      await wait(1800);
      report.note = F.room && F.room.note ? { visible: F.room.note.visible } : null;
      await shot('1-home');
      // 2. La collection (couvertures) avec la fiche du livre choisi.
      openLibrary();
      select(rich.key, true);
      await wait(900);
      report.grid = { cards: $('grid').children.length, detail: document.querySelector('#detail .d-title').textContent, sub: document.querySelector('#detail .d-sub').textContent, where: document.querySelector('#detail .d-where').textContent, tags: document.querySelector('#detail .d-tags').textContent };
      await shot('2-collection');
      $('libSearch').value = 'tome 0';
      renderGrid();
      report.searchHits = document.querySelectorAll('#grid li').length;
      $('libSearch').value = '';
      renderGrid();
      // 3. L'étagère en 3D : la caméra quitte le bureau et se tourne vers les rayons.
      if (report.room) {
        document.querySelector('#libMode button[data-v="room"]').click();
        await until(() => F.room.view === 1, 4000);
        await wait(400);
        await shot('3-shelf');
        // 4. Un livre sorti de l'étagère, avec sa carte de papier.
        const b = F.room.books.find((x) => x.rec === rich) || F.room.books[0];
        F.room.select(b);
        await wait(1500);
        report.card = { hidden: $('shelfCard').hidden, text: $('shelfCard').textContent.trim().replace(/\s+/g, ' ') };
        await shot('4-pulled');
        // 5. « Ouvrir » : retour au bureau, le livre s'ouvre.
        $('shelfCard').querySelector('.go').click();
      } else openRecord(rich);
      const t2 = performance.now();
      await until(() => book.state === 'open', 12000);
      report.opened = { state: book.state, title: book.source && book.source.title, ms: Math.round(performance.now() - t2) };
      await wait(1200);
      await shot('5-reading');
      book.next();
      await wait(1500);
      await saveProgress();
      report.saved = (await db.all()).find((r) => current && r.key === current.key) || null;
      if (report.saved) report.saved = { page: report.saved.page, pages: report.saved.pages, meta: !!report.saved.meta };
      // 6. La nuit : la lampe de bureau seule.
      book.close();
      await until(() => book.state === 'closed', 6000);
      setSetting('theme', 'night');
      await wait(2600);
      await shot('6-night');
      setSetting('theme', 'day');
      await wait(300);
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
