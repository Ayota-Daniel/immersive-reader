#!/usr/bin/env python3
"""Fabrique une bibliothèque de test : des CBZ synthétiques (séries et tomes) + des liens vers de vrais livres.

  python3 -I scripts/make-test-library.py <dossier> [vrai_livre ...]

Les pages sont des JPEG unis numérotés, dessinés par ImageMagick (`magick`).
"""
import os
import subprocess
import sys
import tempfile
import zipfile

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
series = [("Lames d'Acier", "#7a2b22", 8), ("Le Voyage du Héron", "#1f3a5f", 6), ("Nuit Blanche", "#222222", 5), ("Petit Jardin", "#2f5d3a", 4)]
with tempfile.TemporaryDirectory() as tmp:
    for name, color, vols in series:
        os.makedirs(os.path.join(out, name), exist_ok=True)
        for v in range(1, vols + 1):
            pages = []
            for p in range(1, 7):
                img = os.path.join(tmp, f"p{p:02d}.jpg")
                bg = color if p == 1 else "#f4efe4"
                fg = "#f4efe4" if p == 1 else "#333333"
                text = f"{name}\\nTome {v}" if p == 1 else f"page {p}"
                subprocess.run(["magick", "-size", "1050x1500", f"xc:{bg}", "-fill", fg, "-gravity", "center", "-pointsize", "84",
                                "-annotate", "+0+0", text, "-quality", "88", img], check=True)
                pages.append(img)
            path = os.path.join(out, name, f"{name} Tome {v:02d}.cbz")
            with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as z:
                for i, img in enumerate(pages):
                    z.write(img, f"{i + 1:03d}.jpg")
for real in sys.argv[2:]:
    link = os.path.join(out, os.path.basename(real))
    if not os.path.lexists(link):
        os.symlink(real, link)
print(out)
