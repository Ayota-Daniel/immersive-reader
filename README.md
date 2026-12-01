# Immersive Reader — Tauri + Rust

**Un lecteur de PDF, de CBZ et de CBR qui se manipule comme un vrai livre**, dans une pièce en 3D.

À l'ouverture, on est assis à son bureau : le dernier livre lu attend, fermé, avec à côté un petit
papier qui dit où l'on s'est arrêté (« Chapitre 4 · p. 42 »). Autour : la tasse de café, le carnet,
la lampe en laiton, l'étagère murale, la lumière de fin d'après-midi qui entre par la fenêtre.
Pour choisir un autre livre, la caméra se lève et se tourne vers l'étagère : on sort un livre du
rayon, il montre sa couverture, et sa carte propose « Ouvrir ». Pour qui veut moins d'immersion, la
**Collection** présente la même bibliothèque en couvertures, avec une fiche par livre.

L'application est née de Folio 1.3 (Electron) : même livre 3D, même physique du papier, mêmes gestes,
mêmes réglages. Le moteur a été réécrit avec Tauri et Rust (voir plus bas).

![Le bureau](docs/bureau.jpg)

| L'étagère : un livre sorti du rayon | La Collection (couvertures) |
|---|---|
| ![](docs/etagere.jpg) | ![](docs/collection.jpg) |

![La nuit, la lampe de bureau](docs/nuit.jpg)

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

### Publier une version (Windows, macOS, Linux)

Les installateurs sont construits par GitHub Actions (`.github/workflows/release.yml`), sur des machines
Linux, Windows et macOS. La version se change à quatre endroits, qui doivent concorder :
`package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` et `physics/Cargo.toml`.
Ensuite on pousse une étiquette `v` + version :

```bash
git tag v0.1.0
git push origin v0.1.0
```

Le workflow construit `.AppImage`, `.deb`, `.rpm` (Linux), `.exe` et `.msi` (Windows), `.dmg` (macOS
Apple Silicon et Intel), les dépose dans une Release en brouillon, puis la publie quand tout a réussi
(onglet « Actions » pour suivre, environ 20 minutes). Les versions macOS et Windows ne sont pas signées.

---

## 2. La pièce 3D et la Collection

**Trois vues, un seul monde.** Le bureau (accueil), le livre ouvert (lecture) et l'étagère
(bibliothèque) sont trois points de vue dans la même pièce ; on passe de l'un à l'autre par un
mouvement de caméra continu. La Collection (couvertures) se superpose à la pièce.

| Vue | Comment y aller | Ce qu'on y fait |
|---|---|---|
| Bureau | au lancement, « Accueil » | le dernier livre, fermé, et sa carte : clic sur l'un ou l'autre pour reprendre |
| Étagère | « Bibliothèque » (mode Pièce) | survoler un livre le fait dépasser du rayon ; clic : il sort et montre sa couverture ; molette / glisser : parcourir les rayons ; Échap : revenir au bureau |
| Collection | « Couvertures » | onglets Tout / En cours / Terminés / En pause / Abandonnés, tri, recherche, fiche détaillée (résumé, genres, chapitres) ; flèches + Entrée au clavier |

**La lumière est cuite dans Blender.** La pièce est construite par un script (`art/room.py`) : bureau
en noyer, étagère murale, fenêtre à petits bois, lampe en laiton, tasse, carnet, lierre… et des
modèles [Poly Haven](https://polyhaven.com) (licence CC0) pour le décor : plantes en pot, cadres,
encyclopédies, vases, service à thé, chandeliers.
Cycles calcule l'éclairage complet une fois (soleil couchant le jour, lampe de bureau la nuit) et
l'enregistre dans des textures (`src/room/`). L'application n'a plus qu'à les afficher : un rendu
« photo » qui ne coûte presque rien à la carte graphique. Seuls les objets qui bougent (le livre,
les livres de l'étagère, la carte) sont éclairés en direct, avec une lumière accordée à la cuisson.

```bash
# les modèles Poly Haven (~27 Mo, hors git) ; sans eux, la pièce garde des objets modélisés par calcul
python3 -I scripts/fetch-polyhaven.py
# aperçus des deux points de vue (jour et nuit) et d'une vue d'ensemble, sans rien cuire
blender -b --factory-startup -P art/room.py -- preview art/out
# cuisson complète (~12 min sur une GTX 1070 Ti) et export vers l'application
blender -b --factory-startup -P art/room.py -- bake src/room
# ne recuire qu'un groupe (desk, props, case, shell, plants, ivy)
blender -b --factory-startup -P art/room.py -- bake src/room --only=desk
# ouvrir la scène dans Blender pour la retoucher
blender -b --factory-startup -P art/room.py -- save art/out/room.blend
```

**Les informations des livres** viennent du fichier lui-même : `ComicInfo.xml` dans un CBZ (série,
tome, résumé, genres, auteur, sens de lecture manga), propriétés et table des matières d'un PDF.
Les chapitres d'un CBZ sont déduits de ses dossiers (`Ch. 01/…`, `Ch. 02/…`).

---

## 3. Organisation du projet

```
reader/
├── src/                      La page (HTML/CSS/JS), servie par Tauri
│   ├── index.html
│   ├── css/style.css
│   ├── js/
│   │   ├── physics.js        Charge la physique du papier (WebAssembly)
│   │   ├── sources.js        Livres ouverts par Rust + livre d'exemple
│   │   ├── textures.js       Cache des pages pour la carte graphique
│   │   ├── book3d.js         ★ Le livre en 3D (three.js) : livre, caméra, lumière
│   │   ├── room.js           ★ La pièce cuite, l'étagère et ses livres, la carte sur le bureau
│   │   ├── strings.js        Textes français / anglais
│   │   └── app.js            Bibliothèque, réglages, gestes, clavier, son, auto-test
│   ├── room/                 La pièce cuite par Blender (room.glb + textures jour/nuit)
│   ├── wasm/physics.wasm     Produit par `npm run build:wasm`
│   └── vendor/three.min.js   three.js r149
├── art/room.py, art/bake.py  ★ La pièce, modélisée et éclairée par script dans Blender
├── physics/src/lib.rs        ★ La physique du papier en Rust (→ WebAssembly), avec ses tests
├── src-tauri/
│   ├── src/lib.rs            Application : commandes, fenêtre, instance unique, auto-test
│   ├── src/pageserver.rs     Serveur local qui livre les pages à la vue 3D
│   ├── src/library.rs        Bibliothèque (library.json + couvertures JPEG), parcours de dossier
│   ├── src/books/mod.rs      Ouverture d'un livre, rendu d'une page prête pour la carte graphique
│   ├── src/books/meta.rs     Informations d'un livre : ComicInfo.xml, chapitres
│   ├── src/books/zip.rs      Lecture des CBZ (ZIP, ZIP64) sans les charger en entier
│   ├── src/books/rar.rs      Lecture des CBR (RAR 4 et 5, y compris les « .cbz » qui sont des RAR)
│   ├── src/books/pdf.rs      Rendu des PDF par poppler
│   └── tests/real_books.rs   Essai chronométré sur de vrais livres
└── scripts/
    ├── measure.py            Mesure mémoire/CPU de l'application pendant un auto-test
    └── make-test-library.py  Fabrique une bibliothèque de test (séries de CBZ)
```

Les données (bibliothèque, couvertures) sont dans `~/.local/share/app.immersive.reader/`. Les réglages
restent dans le stockage de la page, comme avant.

---

## 4. Ce qui a changé depuis Folio, et pourquoi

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
  les adresses qui commencent par un jeton aléatoire de 128 bits connu de la seule page. Les
  couvertures de la bibliothèque passent aussi par lui : la même adresse marche dans l'application
  construite et sous `npm run dev` (page servie en `http://127.0.0.1:1430`, origine acceptée
  seulement dans un build de debug).
- **NVIDIA + Wayland** : WebKitGTK s'arrête sur « Error 71 (Protocol error) » avec ce pilote. Immersive Reader
  positionne lui-même `__NV_DISABLE_EXPLICIT_SYNC=1` au démarrage (sans effet sur les autres GPU), ce
  qui garde le rendu matériel sans copie. En dernier recours, `WEBKIT_DISABLE_DMABUF_RENDERER=1`
  fonctionne partout mais consomme environ deux fois plus de CPU.

---

## 5. Mesures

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

## 6. Tester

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
`IMMERSIVE_SMOKE_LIBRARY=<dossier>` (parcours du dossier, couvertures et informations, puis bureau,
collection, étagère 3D, livre sorti, lecture et nuit, avec une capture d'écran de chaque vue dans le
dossier de test). `IMMERSIVE_SMOKE_SCRIPT=<fichier.js>` joue un scénario écrit à la main (le corps
d'une fonction asynchrone qui reçoit `ctx` : voir `runScript` dans `app.js`), après le démarrage
normal. `IMMERSIVE_SMOKE_SIZE=1480x960` fixe la taille de la fenêtre (Hyprland). Une
bibliothèque de test (dont une série avec `ComicInfo.xml` et chapitres) :

```bash
python3 -I scripts/make-test-library.py /tmp/biblio-test
```

`IMMERSIVE_TRACE=1` affiche le temps de rendu de chaque page.

---

## 7. Limites connues

- **PDF sous Linux uniquement** (poppler). Sous Windows ou macOS, l'application se compile mais
  refuse les PDF : il faudrait brancher pdfium (`pdfium-render`) dans `src-tauri/src/books/pdf.rs`.
- **AVIF** dans les CBZ : non décodé (page blanche). JPEG, PNG, WebP, GIF et BMP le sont.
- **PDF et archives protégés par mot de passe** : non pris en charge.
- **CBR (RAR)** : lus par la bibliothèque unrar de RARLAB (compilée avec l'application, sous sa
  propre licence, lecture seule). Le format est reconnu aux premiers octets : un « .cbz » qui est en
  réalité un RAR s'ouvre normalement. Une archive RAR « solide » est décompressée en une fois en mémoire.
- **Glisser-déposer** : il passe par Tauri, qui fournit le vrai chemin des fichiers (un livre déposé
  peut donc être rouvert plus tard, ce que la version navigateur ne permettait pas).
- La version « navigateur seul » (`server.js`) n'existe plus : la lecture des livres est faite par Rust.

## 8. Licences

| Composant | Licence |
|---|---|
| [three.js](https://threejs.org) r149 | MIT — `src/vendor/LICENSE-three.txt` |
| [Tauri](https://tauri.app) | MIT / Apache 2.0 |
| [poppler](https://poppler.freedesktop.org) (bibliothèque système, liée dynamiquement) | GPL |
| Crates Rust : image, fast_image_resize, flate2, walkdir, serde | MIT / Apache 2.0 |
| [UnRAR](https://www.rarlab.com) (source C++ de RARLAB, via les crates `unrar` / `unrar_sys`) | licence UnRAR : libre pour décompresser, interdit de s'en servir pour recréer le compresseur RAR |
| Modèles [Poly Haven](https://polyhaven.com) (plantes, cadres, livres, vases, service à thé, chandeliers), cuits dans `src/room/` | CC0 |
