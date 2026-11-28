#!/usr/bin/env python3
"""Télécharge les modèles Poly Haven (licence CC0) utilisés par la pièce, au format glTF 1k.

    python3 -I scripts/fetch-polyhaven.py [dossier]      (par défaut : art/assets/polyhaven)

Chaque modèle va dans son propre dossier (le .gltf, son .bin et ses textures). Les fichiers déjà
présents (même taille) ne sont pas retéléchargés. Ces fichiers ne sont pas dans git : ce script
suffit à les retrouver. Seuls les chemins relatifs simples sont acceptés.
"""
import json
import os
import sys
import urllib.request

MODELS = [
    "potted_plant_01", "potted_plant_02", "fancy_picture_frame_01", "fancy_picture_frame_02",
    "book_encyclopedia_set_01", "ceramic_vase_01", "brass_vase_01", "tea_set_01", "wooden_candlestick",
]
RES = "1k"
UA = {"User-Agent": "immersive-reader-asset-fetch"}


def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        return r.read()


def safe(rel):
    parts = rel.replace("\\", "/").split("/")
    if rel.startswith("/") or any(p in ("", "..", ".") for p in parts):
        raise SystemExit(f"chemin refusé : {rel!r}")
    return os.path.join(*parts)


def fetch(url, dest, size):
    if os.path.exists(dest) and (not size or os.path.getsize(dest) == size):
        return False
    if not url.startswith("https://dl.polyhaven.org/"):
        raise SystemExit(f"adresse inattendue : {url}")
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    data = get(url)
    with open(dest + ".part", "wb") as f:
        f.write(data)
    os.replace(dest + ".part", dest)
    return True


def main():
    out = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else "art/assets/polyhaven")
    total = 0
    for mid in MODELS:
        files = json.loads(get(f"https://api.polyhaven.com/files/{mid}"))
        g = files["gltf"][RES]["gltf"]
        base = os.path.join(out, mid)
        items = [(g["url"], os.path.join(base, os.path.basename(g["url"])), g.get("size"))]
        for rel, info in g.get("include", {}).items():
            items.append((info["url"], os.path.join(base, safe(rel)), info.get("size")))
        n = sum(fetch(u, d, s) for u, d, s in items)
        size = sum(os.path.getsize(d) for _, d, _ in items)
        total += size
        print(f"{mid}: {len(items)} fichiers ({n} téléchargés), {size / 1e6:.1f} Mo")
    print(f"total {total / 1e6:.1f} Mo dans {out}")


if __name__ == "__main__":
    main()
