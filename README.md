# Immersive Reader — Tauri + Rust

**Un lecteur de PDF et de CBZ qui se manipule comme un vrai livre** — réécrit avec Tauri et Rust.

C'est la même application que Folio 1.3 (Electron) : même livre 3D, même physique du papier, mêmes
gestes, même bibliothèque, mêmes réglages, mêmes textes en français et en anglais. Ce qui change,
c'est tout ce qu'il y a dessous.

![Le bureau](docs/accueil.png)

| Page prise à la main | Mode nuit avec veilleuse |
|---|---|
| ![](docs/page-a-la-main.png) | ![](docs/veilleuse.png) |

*Captures de la version 1.3 : l'interface est identique.*

---

## 1. Démarrer

Il faut Rust (avec la cible `wasm32-unknown-unknown`), Node.js, et sous Linux WebKitGTK 4.1 et
poppler-glib (paquets `webkit2gtk-4.1` et `poppler-glib` sous Arch).

```bash
rustup target add wasm32-unknown-unknown
npm install
```

Lancer en développement :

```bash
npm run dev
```

Construire l'exécutable optimisé (`target/release/immersive-reader`) :

```bash
npx tauri build --no-bundle
```

Construire les paquets (.deb, .rpm, AppImage) :

```bash
npm run build
```

Ouvrir directement un livre : `immersive-reader /chemin/tome.cbz`. Si Immersive Reader tourne déjà, le livre s'ouvre dans
la fenêtre existante.

---

## 2. Organisation du projet

```
reader/
├── src/                      La page (HTML/CSS/JS), servie par Tauri
│   ├── index.html
│   ├── css/style.css
│   ├── js/
│   │   ├── physics.js        Charge la physique du papier (WebAssembly)
│   │   ├── sources.js        Livres ouverts par Rust + livre d'exemple
│   │   ├── textures.js       Cache des pages pour la carte graphique
│   │   ├── book3d.js         ★ Le livre en 3D (three.js) : bureau, livre, caméra, lumière
│   │   ├── strings.js        Textes français / anglais
│   │   └── app.js            Bibliothèque, réglages, gestes, clavier, son, auto-test
│   ├── wasm/physics.wasm     Produit par `npm run build:wasm`
│   └── vendor/three.min.js   three.js r149
├── physics/src/lib.rs        ★ La physique du papier en Rust (→ WebAssembly), avec ses tests
├── src-tauri/
│   ├── src/lib.rs            Application : commandes, fenêtre, instance unique, auto-test
│   ├── src/pageserver.rs     Serveur local qui livre les pages à la vue 3D
│   ├── src/library.rs        Bibliothèque (library.json + couvertures JPEG), parcours de dossier
│   ├── src/books/mod.rs      Ouverture d'un livre, rendu d'une page prête pour la carte graphique
│   ├── src/books/zip.rs      Lecture des CBZ (ZIP, ZIP64) sans les charger en entier
│   ├── src/books/pdf.rs      Rendu des PDF par poppler
│   └── tests/real_books.rs   Essai chronométré sur de vrais livres
└── scripts/
    ├── measure.py            Mesure mémoire/CPU de l'application pendant un auto-test
    └── make-test-library.py  Fabrique une bibliothèque de test (séries de CBZ)
```

Les données (bibliothèque, couvertures) sont dans `~/.local/share/app.immersive.reader/`. Les réglages
restent dans le stockage de la page, comme avant.

---

## 3. Ce qui a changé, et pourquoi

| Avant (1.3, Electron) | Maintenant (2.0, Tauri + Rust) |
|---|---|
| Chromium + Node.js embarqués (274 Mo) | WebKit du système + un exécutable Rust de **9,7 Mo** |
| PDF rendus par pdf.js (JavaScript) | PDF rendus par **poppler** (natif), en parallèle de l'interface |
| Images des CBZ décodées et redimensionnées dans la page, sur un canvas | Décodées, redimensionnées (SIMD) et posées sur le papier **en Rust**, hors du fil de l'interface |
| Chaque page gardée deux fois (canvas + texture), toujours en 2048 px (8,6 Mo) | Pixels envoyés directement à la carte graphique puis oubliés ; **~1024 px (3 Mo)** à l'écran, **2048 px seulement pour les pages visibles quand on zoome** |
| Physique du papier en JavaScript | Physique en **Rust → WebAssembly** (1,7× plus rapide), sans copie vers three.js |
| Ombres VSM (flou de la carte d'ombre à chaque image) | Ombres PCF, recalculées **seulement si un objet ou la lampe bouge** |
| Cadrage caméra recalculé 2× par image | Mis en cache |
| Bibliothèque dans IndexedDB, couvertures en data-URL (base64 dans la base) | `library.json` tenu par Rust (écrit en arrière-plan) + couvertures JPEG sur le disque, générées en Rust |
| Un dossier suivi ignore les liens symboliques | Les livres « liens » sont acceptés |

Deux points d'architecture méritent une explication :

- **Les pages passent par un petit serveur HTTP local** (`pageserver.rs`), pas par l'IPC de Tauri.
  Sous Linux, une grosse réponse de l'IPC ou d'un protocole personnalisé est lue par petits morceaux
  sur le fil principal de l'application : une page de 8 Mo prenait ~250 ms et bloquait l'affichage
  (images de 136 ms). Le serveur n'écoute que sur `127.0.0.1`, sur un port aléatoire, et n'accepte que
  les adresses qui commencent par un jeton aléatoire de 128 bits connu de la seule page.
- **NVIDIA + Wayland** : WebKitGTK s'arrête sur « Error 71 (Protocol error) » avec ce pilote. Immersive Reader
  positionne lui-même `__NV_DISABLE_EXPLICIT_SYNC=1` au démarrage (sans effet sur les autres GPU), ce
  qui garde le rendu matériel sans copie. En dernier recours, `WEBKIT_DISABLE_DMABUF_RENDERER=1`
  fonctionne partout mais consomme environ deux fois plus de CPU.

---

## 4. Mesures

Mesuré sur la machine de développement (Ryzen 12 fils, GeForce GTX 1070 Ti, Hyprland/Wayland), avec
**le même scénario** pour les deux versions : ouvrir le livre, 8 tours de page rapprochés, un saut
au milieu, une page en arrière, un zoom, une page tirée à la main, le passage en mode nuit, fermer.
Mémoire = PSS de tous les processus (la mémoire partagée est répartie, la somme est donc juste).

| | 1.3 Electron — CBZ 186 Mo | **2.0 Tauri — CBZ** | 1.3 Electron — PDF 755 p. | **2.0 Tauri — PDF** |
|---|---|---|---|---|
| CPU total du scénario | 14,5 s | **11,7 s** | 13,8 s | **11,1 s** |
| Images de plus de 34 ms (saccades) | 2 | **0** | 3 | **0** |
| Pire image (calcul JavaScript) | 78 ms | **12 ms** | 97 ms | **13 ms** |
| JavaScript par image | 1,36 ms | **0,83 ms** | 1,42 ms | **0,85 ms** |
| Images par seconde | 59 | 61 | 58 | 61 |
| Mémoire au plus haut | 583 Mo | 543 Mo | 550 Mo | 583 Mo |

Au repos (bureau vide, 12 s) : **338 Mo et 1,0 s de CPU** contre 387 Mo et 1,8 s.
Côté Rust : un CBZ de 186 Mo s'ouvre en < 6 ms, une page manga est prête en ~25 ms, une page PDF en
~6 ms, une couverture en ~20 ms (26 couvertures en 0,66 s).

Honnêtement : sur une machine aussi puissante, la version Electron était déjà fluide la plupart du
temps. Le gain le plus visible est la **disparition des saccades** (la 1.3 bloquait l'affichage
80 à 100 ms quand une page arrivait), puis ~20 % de CPU en moins, une application 28× plus légère
sur le disque, et un démarrage sans Chromium. La mémoire en lecture reste du même ordre : c'est
surtout celle du moteur web (WebKit ou Chromium) et du pilote graphique.

---

## 5. Tester

Tous les tests (bibliothèque, ZIP, rendu des pages, serveur de pages, physique du papier) :

```bash
npm test
```

Essai chronométré sur vos propres livres :

```bash
IMMERSIVE_TEST_BOOKS="/chemin/tome.cbz:/chemin/doc.pdf" cargo test --release -p immersive-reader --test real_books -- --nocapture
```

**Auto-test de l'application** : avec `IMMERSIVE_SMOKE=<dossier>`, Immersive Reader utilise un profil séparé (votre
bibliothèque n'est pas touchée), joue le scénario décrit plus haut, écrit `<dossier>/result.json`
(images par seconde, saccades, temps de chargement des pages, zoom, page tirée, nuit, erreurs) et quitte.

```bash
IMMERSIVE_SMOKE=/tmp/reader-test ./target/release/immersive-reader /chemin/tome.cbz
```

Avec mesure de la mémoire, du CPU et des captures d'écran (Hyprland, `grim`) :

```bash
IMMERSIVE_SMOKE=/tmp/reader-test python3 -I scripts/measure.py --out /tmp/reader-test --shots 4,9 -- ./target/release/immersive-reader /chemin/tome.cbz
```

Autres modes : `IMMERSIVE_SMOKE_IDLE=12` (rester immobile, pour mesurer le repos) et
`IMMERSIVE_SMOKE_LIBRARY=<dossier>` (parcours du dossier, couvertures, vues couvertures et étagère,
ouverture depuis la bibliothèque, enregistrement de la progression). Une bibliothèque de test :

```bash
python3 -I scripts/make-test-library.py /tmp/biblio-test
```

`IMMERSIVE_TRACE=1` affiche le temps de rendu de chaque page.

---

## 6. Limites connues

- **PDF sous Linux uniquement** (poppler). Sous Windows ou macOS, l'application se compile mais
  refuse les PDF : il faudrait brancher pdfium (`pdfium-render`) dans `src-tauri/src/books/pdf.rs`.
- **AVIF** dans les CBZ : non décodé (page blanche). JPEG, PNG, WebP, GIF et BMP le sont.
- **CBR (RAR)**, **PDF protégés par mot de passe** : non pris en charge, comme avant.
- **Glisser-déposer** : il passe par Tauri, qui fournit le vrai chemin des fichiers (un livre déposé
  peut donc être rouvert plus tard, ce que la version navigateur ne permettait pas).
- La version « navigateur seul » (`server.js`) n'existe plus : la lecture des livres est faite par Rust.

## 7. Licences

| Composant | Licence |
|---|---|
| [three.js](https://threejs.org) r149 | MIT — `src/vendor/LICENSE-three.txt` |
| [Tauri](https://tauri.app) | MIT / Apache 2.0 |
| [poppler](https://poppler.freedesktop.org) (bibliothèque système, liée dynamiquement) | GPL |
| Crates Rust : image, fast_image_resize, flate2, walkdir, serde | MIT / Apache 2.0 |
