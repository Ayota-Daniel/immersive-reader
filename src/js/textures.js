/* ============================================================================================
   Immersive Reader — textures.js : LE CACHE DES IMAGES DE PAGES
   ============================================================================================

   La carte graphique ne peut pas garder toutes les pages d'un tome en haute définition. Ce cache :
     • rend les pages À LA DEMANDE (d'abord celles qui sont visibles, puis les suivantes probables) ;
     • en garde au plus une douzaine (`cap`) et oublie les plus éloignées de la page lue ;
     • affiche une page blanche « papier » tant qu'une page n'est pas encore prête.

   Différences avec la version d'origine (plus légère, plus rapide) :
     • les pixels arrivent de Rust déjà redimensionnés et centrés sur le papier : plus de canvas
       intermédiaire, plus de drawImage, plus de deuxième copie de chaque page en mémoire ;
     • dès que la texture est envoyée à la carte graphique, la page oublie ses pixels ;
     • la taille des textures suit la taille de la page À L'ÉCRAN (≈ 1,5×, soit ~1024 pixels de haut
       d'habitude, 3 Mo) au lieu d'être toujours de 2048 pixels (8,6 Mo). Quand on zoome, les pages
       visibles sont rechargées en 2048 pixels ; la version légère reste affichée en attendant.
   ============================================================================================ */
(function () {
  'use strict';
  const F = (window.Reader = window.Reader || {});
  const T = window.THREE;
  const PAPER = '#f6f3ea';

  /** Petite texture unie (utilisée pour la page blanche d'attente). */
  function solidTexture(css) {
    const c = document.createElement('canvas');
    c.width = c.height = 4;
    const g = c.getContext('2d');
    g.fillStyle = css;
    g.fillRect(0, 0, 4, 4);
    const t = new T.CanvasTexture(c);
    t.encoding = T.sRGBEncoding;
    return t;
  }

  /** Couleur moyenne d'une page (pour teinter la reliure avec la couverture), sur un pixel sur ~64. */
  function averageOf(data) {
    let r = 0, g = 0, b = 0, n = 0;
    const step = 4 * 61;
    for (let i = 0; i < data.length; i += step) { r += data[i]; g += data[i + 1]; b += data[i + 2]; n++; }
    return n ? [r / n / 255, g / n / 255, b / n / 255] : null;
  }
  function averageOfCanvas(canvas) {
    const c = document.createElement('canvas');
    c.width = c.height = 16;
    const g = c.getContext('2d');
    g.drawImage(canvas, 0, 0, 16, 16);
    return averageOf(g.getImageData(0, 0, 16, 16).data);
  }

  class PageTextures {
    /** onReady(i, entrée) est appelé dès qu'une page est prête, pour redessiner la scène. */
    constructor(renderer, onReady) {
      this.renderer = renderer;
      this.onReady = onReady;
      this.blank = solidTexture(PAPER);
      this.map = new Map(); // numéro de page → { tex, avg (couleur moyenne), state : 'loading' | 'ready' | 'error' }
      this.hiMap = new Map(); // pages visibles en haute définition (seulement quand on zoome)
      this.detail = false;    // vrai : on veut la haute définition pour les pages visibles
      this.visible = [];
      this.nearby = [];
      this.source = null;
      this.gen = 0;         // « génération » : change à chaque nouveau livre, pour ignorer les rendus périmés
      this.active = 0;      // nombre de rendus en cours
      this.cap = 12;        // nombre maximal de pages gardées en mémoire
      this.maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
      this.stats = { loads: 0, ms: 0 };
    }

    /**
     * Hauteur des textures. Normale : ~1,5× la hauteur d'une page à l'écran sans zoom (le livre ouvert
     * occupe au plus ~65 % de la hauteur de la fenêtre), au moins 1024. Haute définition (zoom) : 2048.
     */
    static heightFor(renderer, hi) {
      const max = Math.min(2048, renderer.capabilities.maxTextureSize);
      if (hi) return max;
      const pagePx = window.innerHeight * Math.min(window.devicePixelRatio || 1, 2) * 0.65;
      return Math.min(max, Math.max(1024, Math.round(pagePx * 1.5)));
    }

    /** Nouveau livre : on vide le cache et on fixe la taille des textures selon la proportion des pages. */
    setSource(source, aspect) {
      this.clear();
      this.source = source;
      this.aspect = aspect;
      this.h = PageTextures.heightFor(this.renderer, false);
      this.w = Math.round(this.h * aspect);
      this.hiH = PageTextures.heightFor(this.renderer, true);
      this.hiW = Math.round(this.hiH * aspect);
      this.parallel = 2;   // rendus simultanés (Rust les fait en parallèle, sur d'autres fils)
    }

    /** Oublie toutes les pages (et libère la mémoire graphique). */
    clear() {
      this.gen++;
      this.active = 0;
      for (const e of this.map.values()) if (e.tex) e.tex.dispose();
      for (const e of this.hiMap.values()) if (e.tex) e.tex.dispose();
      this.map.clear();
      this.hiMap.clear();
      this.detail = false;
      this.visible = [];
      this.nearby = [];
    }

    /** Texture d'une page (la page blanche tant qu'elle n'est pas prête). */
    get(i) {
      if (i < 0) return this.blank;
      const hi = this.hiMap.get(i);
      if (hi && hi.tex) return hi.tex;
      const e = this.map.get(i);
      return e && e.tex ? e.tex : this.blank;
    }

    /** Zoom : vrai = charger les pages visibles en haute définition ; faux = libérer cette mémoire. */
    setDetail(on) {
      if (on === this.detail) return;
      this.detail = on;
      if (!on) {
        for (const e of this.hiMap.values()) if (e.tex) e.tex.dispose();
        this.hiMap.clear();
      }
      this.pump();
    }
    entry(i) { return this.map.get(i); }

    /** Indique ce qui est à l'écran maintenant (prioritaire) et ce qui viendra probablement ensuite. */
    demand(visible, nearby) {
      this.visible = visible.filter((i) => i >= 0);
      this.nearby = nearby.filter((i) => i >= 0);
      this.pump();
    }

    /** Lance de nouveaux rendus tant qu'il reste de la place : pages visibles d'abord, voisines ensuite. */
    pump() {
      if (!this.source) return;
      while (this.active < this.parallel) {
        let next = this.visible.find((i) => !this.map.has(i));
        if (next === undefined && this.detail) {
          // Haute définition : seulement les pages visibles (2 à 4), après les versions normales.
          // (les deux premières pages « visibles » sont la double page ouverte ; la suite : couverture, feuilles en vol)
          const hi = this.visible.slice(0, 2).find((i) => !this.hiMap.has(i) && this.map.has(i) && this.map.get(i).state === 'ready');
          if (hi !== undefined) { this.load(hi, true); continue; }
        }
        if (next === undefined) next = this.nearby.find((i) => !this.map.has(i));
        if (next === undefined) return;
        this.load(next);
      }
    }

    /** Fait de la page i une texture (hi : en haute définition, pour le zoom). */
    async load(i, hi) {
      const gen = this.gen;
      const e = { tex: null, avg: null, state: 'loading', hi: !!hi };
      (hi ? this.hiMap : this.map).set(i, e);
      this.active++;
      const t0 = performance.now();
      try {
        const img = await this.source.render(i, hi ? this.hiW : this.w, hi ? this.hiH : this.h);
        if (gen !== this.gen) return;
        if (hi && !this.detail) { this.hiMap.delete(i); return; }   // le zoom a été annulé entre-temps
        let tex;
        if (img.data) {
          // Pixels bruts venus de Rust : ils deviennent directement la texture (lignes déjà de bas en haut).
          tex = new T.DataTexture(img.data, img.width, img.height, T.RGBAFormat, T.UnsignedByteType);
          tex.flipY = false;
          tex.magFilter = T.LinearFilter;
          if (i === 0 && !hi) e.avg = averageOf(img.data);
          // Une fois envoyés à la carte graphique, les pixels ne servent plus : on les libère.
          tex.onUpdate = () => { tex.image.data = null; tex.onUpdate = null; };
        } else {
          // Livre d'exemple : un canvas dessiné dans la page.
          tex = new T.CanvasTexture(img);
          if (i === 0 && !hi) e.avg = averageOfCanvas(img);
        }
        tex.encoding = T.sRGBEncoding;
        tex.anisotropy = this.maxAniso;
        tex.minFilter = T.LinearMipmapLinearFilter;
        tex.generateMipmaps = true;
        tex.needsUpdate = true;
        e.tex = tex;
        e.state = 'ready';
        this.stats.loads++;
        this.stats.ms += performance.now() - t0;
        this.stats.bytes = (this.stats.bytes || 0) + (img.data ? img.data.length : 0);
        this.evict();
        this.onReady(i, e);
      } catch (err) {
        e.state = 'error';
        console.warn('Page ' + (i + 1) + ' could not be rendered:', err);
      } finally {
        if (gen === this.gen) {
          this.active--;
          this.pump();
        }
      }
    }

    /** Libère les pages les moins utiles quand le cache est plein. */
    evict() {
      // Haute définition : seulement pour ce qui est à l'écran.
      for (const [i, e] of this.hiMap) {
        if (e.state !== 'loading' && !this.visible.slice(0, 2).includes(i)) { if (e.tex) e.tex.dispose(); this.hiMap.delete(i); }
      }
      if (this.map.size <= this.cap) return;
      const keep = new Set(this.visible.concat(this.nearby));
      for (const [i, e] of this.map) {
        if (this.map.size <= this.cap) break;
        if (keep.has(i) || e.state === 'loading') continue;
        if (e.tex) e.tex.dispose();
        this.map.delete(i);
      }
    }
  }

  F.PageTextures = PageTextures;
  F.solidTexture = solidTexture;
  F.PAPER = PAPER;
})();
