// Compile la physique du papier (physics/, Rust) en WebAssembly et la copie dans src/wasm/.
// Script Node plutôt qu'une ligne de package.json : la syntaxe « VAR=valeur commande » ne marche pas
// sous Windows, et la compilation de la version publiée se fait aussi sous Windows et macOS.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...process.env, RUSTFLAGS: '-C target-feature=+simd128' };
delete env.CARGO_BUILD_TARGET; // la cible de l'application (CI) ne doit pas s'appliquer au module wasm
const r = spawnSync('cargo', ['build', '-p', 'immersive-physics', '--release', '--target', 'wasm32-unknown-unknown'], { cwd: root, env, stdio: 'inherit', shell: process.platform === 'win32' });
if (r.status !== 0) process.exit(r.status ?? 1);
mkdirSync(join(root, 'src/wasm'), { recursive: true });
copyFileSync(join(root, 'target/wasm32-unknown-unknown/release/immersive_physics.wasm'), join(root, 'src/wasm/physics.wasm'));
