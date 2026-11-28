/* ============================================================================================
   Immersive Reader — physics.js : CHARGE LA PHYSIQUE DU PAPIER (Rust compilé en WebAssembly)
   ============================================================================================
   Le module (wasm/physics.wasm, source : physics/src/lib.rs) contient la simulation des feuilles.
   Il n'alloue jamais de mémoire : ses tableaux de positions et de normales ont donc une adresse
   fixe, et on les donne tels quels à three.js (Float32Array posés sur la mémoire du module) —
   aucune copie entre la simulation et la carte graphique.
   ============================================================================================ */
(function () {
  'use strict';
  const F = (window.Reader = window.Reader || {});

  F.loadPhysics = async function () {
    const bytes = await (await fetch('wasm/physics.wasm')).arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const x = instance.exports;
    const NS = x.grid_ns(), NZ = x.grid_nz();
    const count = (NS + 1) * (NZ + 1);
    const buffer = x.memory.buffer;
    F.phys = {
      x, NS, NZ, max: x.max_sheets(),
      pos: (id) => new Float32Array(buffer, x.pos_ptr(id), count * 3),
      nor: (id) => new Float32Array(buffer, x.nor_ptr(id), count * 3),
      // La mémoire ne doit jamais grandir (sinon les tableaux ci-dessus deviendraient invalides).
      intact: () => x.memory.buffer === buffer,
    };
    return F.phys;
  };
})();
