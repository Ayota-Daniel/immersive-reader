/* ============================================================================================
   Immersive Reader — sources.js : LES LIVRES (PDF et CBZ par Rust, et le livre d'exemple)
   ============================================================================================

   Toutes les sources ont la même forme, ce qui permet au reste de l'application d'ignorer le
   format réel du livre :

       source.title        titre affiché
       source.pageCount    nombre de pages
       source.kind         'pdf' | 'cbz' | 'sample'
       source.aspect()     → proportion largeur/hauteur d'une page (pour dimensionner le livre 3D)
       source.render(i, w, h) → la page i, centrée sur le papier dans une boîte w × h :
                              { data, width, height } (pixels RGBA prêts pour la carte graphique)
                              ou un canvas (livre d'exemple)
       source.destroy()    libère la mémoire

   PDF et CBZ ne sont plus lus dans la page : c'est Rust (src-tauri/src/books) qui ouvre le fichier,
   décode et redimensionne l'image, et renvoie directement les pixels de la texture, en binaire.
   La page ne garde aucune copie de ces pixels une fois envoyés à la carte graphique.
   ============================================================================================ */
(function () {
  'use strict';
  const F = (window.Reader = window.Reader || {});
  const TAURI = window.__TAURI__ || null;
  const invoke = TAURI ? TAURI.core.invoke : () => Promise.reject(new Error('no-native'));
  F.invoke = invoke;
  F.TAURI = TAURI;
  // Serveur local de Rust (http://127.0.0.1:<port>/<jeton>/) : pages et couvertures. F.ready() le
  // demande une fois au démarrage, avant le premier affichage de la bibliothèque.
  F.PAGE_BASE = '';
  F.COVER_BASE = '';
  F.ready = async () => {
    if (!F.PAGE_BASE) F.PAGE_BASE = await invoke('page_base');
    F.COVER_BASE = F.PAGE_BASE + 'cover/';
  };

  /** Source PDF ou CBZ ouverte par Rust. */
  class NativeSource {
    constructor(info) {
      this.id = info.id;
      this.title = info.title;
      this.name = info.name;
      this.size = info.size;
      this.path = info.path;
      this.pageCount = info.pageCount;
      this.kind = info.kind;
      this._aspect = info.aspect;
    }
    async aspect() { return this._aspect; }
    /** La page i, prête à devenir une texture : 8 octets d'en-tête (largeur, hauteur), puis RGBA. */
    async render(i, w, h) {
      // Serveur local de Rust (http://127.0.0.1:<port>/<jeton>/) : bien plus rapide que l'IPC pour 8 Mo.
      if (!F.PAGE_BASE) await F.ready();
      const r = await fetch(F.PAGE_BASE + 'page/' + this.id + '/' + i + '?w=' + w + '&h=' + h);
      if (!r.ok) throw new Error(await r.text());
      const buf = await r.arrayBuffer();
      const head = new DataView(buf, 0, 8);
      const width = head.getUint32(0, true), height = head.getUint32(4, true);
      return { data: new Uint8Array(buf, 8, width * height * 4), width, height };
    }
    destroy() { invoke('close_book', { id: this.id }).catch(() => {}); }
  }

  /**
   * Ouvre un livre du disque. Les erreurs portent un code court ('bad-pdf', 'cbr'…)
   * traduit en message clair par app.js.
   */
  F.openPath = async function (path) {
    try {
      return new NativeSource(await invoke('open_book', { path }));
    } catch (err) {
      throw new Error(typeof err === 'string' ? err : (err && err.message) || 'generic');
    }
  };

  /* ---------- Livre d'exemple intégré ----------
     Il est dessiné à la volée (aucune image fournie) et sert aussi de mode d'emploi.
     Textes en anglais et en français ; la langue suit le réglage de l'application. */

  const SAMPLE = {
    en: {
      title: 'A Reader’s Manual', cover: ['A Reader’s', 'Manual'], sub: 'how to hold this book', edition: 'SAMPLE EDITION',
      head: 'A READER’S MANUAL', tagline: 'ten short pages on turning pages', end: ['That is the whole of it.', 'Close the book and open one of your own.'],
      pages: [
        ['I', 'Turn a page', 'Click the page you want to turn. Or take it by the edge and pull it across — let go past the middle and it falls on its own.'],
        ['II', 'Let it go back', 'Change your mind halfway? Release the sheet before the fold and it settles back where it came from.'],
        ['III', 'From the keyboard', 'Arrow keys turn pages in the reading direction. Space goes forward. Home and End jump to either cover.'],
        ['IV', 'Lean closer', 'Scroll to bring the page nearer, right under the pointer. While you are close, drag to move around the spread.'],
        ['V', 'Right to left', 'Manga reads from the other side. In the settings, the reading direction rebinds the book so the spine sits on the right.'],
        ['VI', 'The pace', 'Contemplative, natural or brisk: the speed of the movement is yours to set, and so is the suppleness of the paper.'],
        ['VII', 'At night', 'Put out the day. A night light warms the pages; in torch mode it follows your pointer across the desk.'],
        ['VIII', 'Thumb through', 'The strip along the bottom is the fore-edge of the book. Drag it to riffle straight to another place.'],
        ['IX', 'Where you stopped', 'Close the book whenever you like. It remembers the spread and opens there next time, the same way a book would.'],
        ['X', 'Your own books', 'Add your PDF and CBZ files to the library, or a whole folder. Nothing is uploaded; it all stays on this computer.'],
      ],
    },
    fr: {
      title: 'Petit manuel du lecteur', cover: ['Petit manuel', 'du lecteur'], sub: 'comment tenir ce livre', edition: 'ÉDITION D’EXEMPLE',
      head: 'PETIT MANUEL DU LECTEUR', tagline: 'dix courtes pages sur l’art de tourner les pages', end: ['Voilà, c’est tout.', 'Fermez ce livre et ouvrez l’un des vôtres.'],
      pages: [
        ['I', 'Tourner une page', 'Cliquez sur la page à tourner. Ou prenez-la par le bord et tirez-la de l’autre côté : passé le milieu, lâchez, elle retombe toute seule.'],
        ['II', 'La laisser revenir', 'Un doute à mi-chemin ? Lâchez la feuille avant le pli : elle se recouche là d’où elle vient.'],
        ['III', 'Au clavier', 'Les flèches tournent les pages dans le sens de lecture. Espace avance. Début et Fin mènent aux deux couvertures.'],
        ['IV', 'S’approcher', 'La molette rapproche la page, juste sous le pointeur. De près, faites glisser pour vous déplacer sur la double page.'],
        ['V', 'De droite à gauche', 'Le manga se lit dans l’autre sens. Dans les réglages, le sens de lecture relie le livre pour que le dos passe à droite.'],
        ['VI', 'Le rythme', 'Contemplatif, naturel ou vif : la vitesse du mouvement se règle, tout comme la souplesse du papier.'],
        ['VII', 'La nuit', 'Éteignez le jour. Une veilleuse réchauffe les pages ; en mode torche, elle suit votre pointeur sur le bureau.'],
        ['VIII', 'Feuilleter', 'La bande du bas est la tranche du livre. Faites-la glisser pour sauter directement ailleurs.'],
        ['IX', 'Là où vous étiez', 'Fermez le livre quand vous voulez. Il se souvient de la page et s’y rouvre, comme un vrai.'],
        ['X', 'Vos livres', 'Ajoutez vos PDF et CBZ à la bibliothèque, ou un dossier entier. Rien n’est envoyé : tout reste sur cet ordinateur.'],
      ],
    },
  };

  /** Écrit un texte sur plusieurs lignes, en revenant à la ligne quand la largeur maxW est atteinte. */
  function wrapText(ctx, text, x, y, maxW, lh) {
    let line = '';
    for (const word of text.split(' ')) {
      const test = line ? line + ' ' + word : word;
      if (ctx.measureText(test).width > maxW && line) {
        ctx.fillText(line, x, y);
        line = word;
        y += lh;
      } else line = test;
    }
    if (line) ctx.fillText(line, x, y);
    return y + lh;
  }

  /** Fond de page : couleur papier et léger grain aléatoire. */
  function paperGrain(ctx, w, h, tone) {
    ctx.fillStyle = tone;
    ctx.fillRect(0, 0, w, h);
    ctx.globalAlpha = 0.035;
    for (let i = 0; i < 2600; i++) {
      ctx.fillStyle = i % 2 ? '#000' : '#fff';
      ctx.fillRect(Math.random() * w, Math.random() * h, 1.5, 1.5);
    }
    ctx.globalAlpha = 1;
  }

  class SampleSource {
    constructor(lang) {
      this.text = SAMPLE[lang] || SAMPLE.en;
      this.title = this.text.title;
      this.pageCount = this.text.pages.length + 4;
      this.kind = 'sample';
    }
    async aspect() { return 0.69; }
    /** Pages : 0 = couverture, 1 = page de titre, 2…11 = les dix leçons, avant-dernière = fin, dernière = dos. */
    async render(i, maxW, maxH) {
      const h = Math.round(Math.min(maxH, maxW / 0.69));
      const w = Math.round(h * 0.69);
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      const u = h / 1000;   // unité de dessin : tout est exprimé en millièmes de la hauteur de page
      const serif = '"Iowan Old Style","Palatino Linotype",Palatino,"Book Antiqua",Georgia,serif';
      const last = this.pageCount - 1;
      const tx = this.text;

      if (i === 0 || i === last) {
        ctx.fillStyle = '#1f3a2e';
        ctx.fillRect(0, 0, w, h);
        ctx.strokeStyle = '#c9b27a';
        ctx.lineWidth = 2 * u;
        ctx.strokeRect(38 * u, 38 * u, w - 76 * u, h - 76 * u);
        ctx.lineWidth = 0.8 * u;
        ctx.strokeRect(48 * u, 48 * u, w - 96 * u, h - 96 * u);
        ctx.fillStyle = '#e8dcbc';
        ctx.textAlign = 'center';
        if (i === 0) {
          ctx.font = `${22 * u}px ${serif}`;
          ctx.fillText('F O L I O', w / 2, 210 * u);
          ctx.font = `italic ${78 * u}px ${serif}`;
          ctx.font = `italic ${(tx.cover[0].length > 11 ? 62 : 78) * u}px ${serif}`;
          ctx.fillText(tx.cover[0], w / 2, 420 * u);
          ctx.fillText(tx.cover[1], w / 2, 510 * u);
          ctx.fillRect(w / 2 - 40 * u, 570 * u, 80 * u, 1.5 * u);
          ctx.font = `${20 * u}px ${serif}`;
          ctx.fillText(tx.sub, w / 2, 625 * u);
          ctx.font = `${17 * u}px ${serif}`;
          ctx.fillText(tx.edition, w / 2, 880 * u);
        } else {
          ctx.font = `italic ${26 * u}px ${serif}`;
          ctx.fillText('Immersive Reader', w / 2, 520 * u);
        }
        return c;
      }

      paperGrain(ctx, w, h, '#f6f2e7');
      ctx.fillStyle = '#2a2722';
      const m = 92 * u;

      if (i === 1) {
        ctx.textAlign = 'center';
        ctx.font = `italic ${50 * u}px ${serif}`;
        ctx.fillText(tx.title, w / 2, 400 * u);
        ctx.fillRect(w / 2 - 30 * u, 440 * u, 60 * u, 1.2 * u);
        ctx.font = `${19 * u}px ${serif}`;
        ctx.fillText(tx.tagline, w / 2, 490 * u);
        return c;
      }
      if (i === last - 1) {
        ctx.textAlign = 'center';
        ctx.font = `italic ${26 * u}px ${serif}`;
        ctx.fillText(tx.end[0], w / 2, 470 * u);
        ctx.font = `${18 * u}px ${serif}`;
        ctx.fillText(tx.end[1], w / 2, 520 * u);
        return c;
      }

      const p = tx.pages[i - 2];
      const item = { n: p[0], h: p[1], b: p[2] };
      ctx.textAlign = 'left';
      ctx.font = `${17 * u}px ${serif}`;
      ctx.fillStyle = '#8a8272';
      ctx.fillText(tx.head, m, 96 * u);
      ctx.fillStyle = '#b9482f';
      ctx.font = `${150 * u}px ${serif}`;
      ctx.fillText(item.n, m - 4 * u, 330 * u);
      ctx.fillStyle = '#2a2722';
      ctx.font = `italic ${50 * u}px ${serif}`;
      ctx.fillText(item.h, m, 430 * u);
      ctx.fillRect(m, 462 * u, 56 * u, 1.5 * u);
      ctx.font = `${25 * u}px ${serif}`;
      wrapText(ctx, item.b, m, 530 * u, w - 2 * m, 40 * u);
      ctx.font = `${18 * u}px ${serif}`;
      ctx.fillStyle = '#8a8272';
      ctx.textAlign = 'center';
      ctx.fillText(String(i), w / 2, 940 * u);
      return c;
    }
    destroy() {}
  }

  F.SampleSource = SampleSource;
})();
