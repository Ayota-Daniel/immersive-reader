"""Cuisson de la lumière de la pièce et export pour l'application (appelé par room.py).

Pour chaque groupe d'objets (bureau, objets posés, étagère, pièce) :
  1. les objets sont réunis en un seul maillage, qui reçoit un dépliage UV propre (« bake ») ;
  2. Cycles calcule l'éclairage complet (lumière directe, rebonds, ombres douces) deux fois :
     le jour (soleil de fin d'après-midi) et la nuit (lampe de bureau) ;
  3. le résultat (une image en lumière « physique », sans limite de luminosité) est ramené à
     l'écran par une courbe de type cinéma (ACES), puis enregistré en JPEG.
L'application affiche ces textures telles quelles et passe de l'une à l'autre pour le jour et la nuit.

Sorties (dans le dossier donné) : room.glb (géométrie + repères + caméras), <groupe>_day.jpg,
<groupe>_night.jpg et room.json (tailles, exposition).
"""
import json
import math
import os
import subprocess
import time

import bpy
import numpy as np

EXPOSURE = {"day": 1.25, "night": 1.6}


def aces(x):
    """Courbe ACES (approximation de Narkowicz) : écrase doucement les hautes lumières."""
    return np.clip((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0, 1)


def to_srgb(x):
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(np.maximum(x, 1e-9), 1 / 2.4) - 0.055)


def normalize_uv(ob):
    """Met le dépliage d'un objet à l'échelle de sa surface réelle (même densité de pixels partout).
    Par objet entier, et non par îlot : un îlot écrasé par la simplification ne peut pas tout envahir."""
    me = ob.data
    uv = me.uv_layers["bake"].data
    mw = ob.matrix_world
    area3d = uvarea = 0.0
    for p in me.polygons:
        vs = [mw @ me.vertices[i].co for i in p.vertices]
        for k in range(1, len(vs) - 1):
            area3d += (vs[k] - vs[0]).cross(vs[k + 1] - vs[0]).length / 2
        us = [uv[i].uv for i in p.loop_indices]
        for k in range(1, len(us) - 1):
            a, b, c = us[0], us[k], us[k + 1]
            uvarea += abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)) / 2
    if uvarea <= 1e-12 or area3d <= 0:
        return
    k = math.sqrt(area3d / uvarea)
    for d in uv:
        d.uv = d.uv * k


def select_only(objs, active=None):
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = active or objs[0]


def join_group(name, objs, planar=False, margin=None):
    """Réunit les objets d'un groupe en un maillage « bake_<nom> » avec un seul dépliage UV.

    Les modèles importés gardent leur propre dépliage (propre, peu d'îlots) ; les objets modélisés par
    calcul reçoivent une projection automatique ; puis tous les îlots sont rangés ensemble dans la
    texture (pack_islands), sans se chevaucher.

    margin : None = marge fixe en part de l'image (8 pixels sur 4096) autour de chaque îlot ; ou une
    marge en mètres (« ADD »), proportionnée à l'objet — pour un groupe aux milliers de petits îlots
    (modèles simplifiés), où les marges fixes occuperaient presque toute l'image."""
    imported = [o for o in objs if len(o.data.uv_layers)]
    made = [o for o in objs if not len(o.data.uv_layers)]
    for o in imported:
        me = o.data
        src = me.uv_layers.active or me.uv_layers[0]
        src.name = "bake"
        for uv in [u for u in me.uv_layers if u.name != "bake"]:
            me.uv_layers.remove(uv)
    if made and not planar:
        select_only(made)
        if len(made) > 1:
            bpy.ops.object.join()
        joined = bpy.context.view_layer.objects.active
        joined.data.uv_layers.new(name="bake")
        bpy.ops.object.mode_set(mode="EDIT")
        bpy.ops.mesh.select_all(action="SELECT")
        bpy.ops.uv.smart_project(angle_limit=math.radians(60), island_margin=0.0, area_weight=0.0, correct_aspect=True, scale_to_bounds=False)
        bpy.ops.object.mode_set(mode="OBJECT")
        made = [joined]
    parts = made + imported
    for o in parts:
        if "bake" in o.data.uv_layers:
            normalize_uv(o)
    select_only(parts)
    if len(parts) > 1:
        bpy.ops.object.join()
    ob = bpy.context.view_layer.objects.active
    ob.name = ob.data.name = "bake_" + name
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    me = ob.data
    if planar:
        # Le plateau du bureau : projection vue de dessus qui remplit toute l'image (le dessus est la
        # seule face qui compte ; les chants, très fins, reprennent la couleur du bord).
        while me.uv_layers:
            me.uv_layers.remove(me.uv_layers[0])
        uv = me.uv_layers.new(name="bake")
        xs = [v.co.x for v in me.vertices]
        ys = [v.co.y for v in me.vertices]
        x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
        m = 0.004
        for loop in me.loops:
            co = me.vertices[loop.vertex_index].co
            uv.data[loop.index].uv = (m + (1 - 2 * m) * (co.x - x0) / (x1 - x0), m + (1 - 2 * m) * (co.y - y0) / (y1 - y0))
        return ob
    # Tous les îlots dans la même texture (leurs tailles relatives sont gardées).
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.select_all(action="SELECT")
    if margin is None:
        bpy.ops.uv.pack_islands(udim_source="CLOSEST_UDIM", rotate=True, margin_method="FRACTION", margin=0.002)
    else:
        bpy.ops.uv.pack_islands(udim_source="CLOSEST_UDIM", rotate=True, margin_method="ADD", margin=margin)
    bpy.ops.object.mode_set(mode="OBJECT")
    return ob


def bake_into(ob, img):
    """Cuit l'éclairage complet de `ob` dans l'image `img`."""
    for slot in ob.material_slots:
        nt = slot.material.node_tree
        node = nt.nodes.get("__bake__") or nt.nodes.new("ShaderNodeTexImage")
        node.name = "__bake__"
        node.image = img
        nt.nodes.active = node
    bpy.ops.object.select_all(action="DESELECT")
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob
    bpy.ops.object.bake(type="COMBINED", margin=10, margin_type="EXTEND", use_clear=True)


def save_jpeg(img, kind, path):
    w, h = img.size
    px = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    px = px.reshape(h, w, 4)
    rgb = to_srgb(aces(px[:, :, :3] * EXPOSURE[kind]))
    out = bpy.data.images.new(os.path.basename(path) + ".tmp", w, h, alpha=False, float_buffer=False)
    rgba = np.ones((h, w, 4), dtype=np.float32)
    rgba[:, :, :3] = rgb
    out.pixels.foreach_set(rgba.ravel())
    png = path[:-4] + ".png"
    out.filepath_raw = png
    out.file_format = "PNG"
    out.save()
    bpy.data.images.remove(out)
    # JPEG (bien plus léger que le PNG) ; ImageMagick fait la conversion.
    subprocess.run(["magick", png, "-quality", "88", "-sampling-factor", "4:2:0", path], check=True)
    os.remove(png)


def bake_mask(ob, img):
    """Masque de transparence d'un groupe (feuilles découpées) : chaque matière émet son alpha
    (1 pour les matières opaques), et on cuit cette émission. Les branchements d'origine sont rétablis."""
    undo = []
    for slot in ob.material_slots:
        nt = slot.material.node_tree
        out = next(n for n in nt.nodes if n.type == "OUTPUT_MATERIAL" and n.is_active_output)
        old = out.inputs["Surface"].links[0].from_socket if out.inputs["Surface"].links else None
        em = nt.nodes.new("ShaderNodeEmission")
        bsdf = nt.nodes.get("Principled BSDF")
        alpha = bsdf.inputs["Alpha"] if bsdf else None
        if alpha is not None and alpha.is_linked:
            nt.links.new(alpha.links[0].from_socket, em.inputs["Color"])
        else:
            em.inputs["Color"].default_value = (1, 1, 1, 1) if alpha is None else (alpha.default_value,) * 3 + (1,)
        nt.links.new(em.outputs["Emission"], out.inputs["Surface"])
        undo.append((nt, out, old, em))
    for slot in ob.material_slots:
        nt = slot.material.node_tree
        node = nt.nodes.get("__bake__") or nt.nodes.new("ShaderNodeTexImage")
        node.name = "__bake__"
        node.image = img
        nt.nodes.active = node
    bpy.ops.object.select_all(action="DESELECT")
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob
    bpy.ops.object.bake(type="EMIT", margin=4, margin_type="EXTEND", use_clear=True)
    for nt, out, old, em in undo:
        if old is not None:
            nt.links.new(old, out.inputs["Surface"])
        nt.nodes.remove(em)


def save_mask(img, path):
    w, h = img.size
    px = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    v = (px.reshape(h, w, 4)[:, :, 0] > 0.5).astype(np.float32)
    out = bpy.data.images.new(os.path.basename(path) + ".tmp", w, h, alpha=False, float_buffer=False)
    rgba = np.ones((h, w, 4), dtype=np.float32)
    rgba[:, :, 0] = rgba[:, :, 1] = rgba[:, :, 2] = v
    out.pixels.foreach_set(rgba.ravel())
    out.filepath_raw = path
    out.file_format = "PNG"
    out.save()
    bpy.data.images.remove(out)


def run(out, sizes, night_div, lights, cycles, quick, only=None, masked=(), double=(), margins=None):
    """only : ne recuire que ces groupes (les autres textures déjà produites sont gardées).
    masked : groupes dont on cuit aussi le masque de transparence (<groupe>_mask.png).
    double : groupes affichés des deux côtés (faces simples, comme des feuilles).
    margins : marge de rangement des îlots par groupe (voir join_group)."""
    os.makedirs(out, exist_ok=True)
    sc = bpy.context.scene
    cycles(48 if quick else 320)
    sc.cycles.use_denoising = False
    sc.render.bake.margin = 10

    groups = {}
    for ob in list(bpy.data.collections["room"].objects):
        g = ob.get("bake")
        if ob.type == "MESH" and g in sizes:
            groups.setdefault(g, []).append(ob)
    baked = {g: join_group(g, objs, planar=(g == "desk"), margin=(margins or {}).get(g)) for g, objs in groups.items()}

    manifest = {"groups": {g: {k: [sizes[g][0] // (night_div if k == "night" else 1), sizes[g][1] // (night_div if k == "night" else 1)] for k in ("day", "night")} for g in baked}, "exposure": EXPOSURE}
    for kind in ("day", "night"):
        lights(kind)
        for g, ob in baked.items():
            if only and g not in only:
                continue
            w, h = sizes[g]
            if quick:
                w, h = w // 4, h // 4
            t0 = time.time()
            # La nuit est cuite à pleine taille puis réduite : la moyenne des pixels efface le grain
            # (la lumière d'une seule lampe en produit beaucoup).
            img = bpy.data.images.new(f"{g}_{kind}", w, h, float_buffer=True)
            bake_into(ob, img)
            if kind == "night":
                img.scale(w // night_div, h // night_div)
                w, h = w // night_div, h // night_div
            save_jpeg(img, kind, os.path.join(out, f"{g}_{kind}.jpg"))
            manifest["groups"].setdefault(g, {})[kind] = [w, h]
            print(f"BAKED {g} {kind} {w}x{h} in {time.time() - t0:.0f} s", flush=True)

    for g in masked:
        if g in baked and (not only or g in only):
            w, h = sizes[g]
            if quick:
                w, h = w // 4, h // 4
            img = bpy.data.images.new(f"{g}_mask", w, h, float_buffer=True)
            bake_mask(baked[g], img)
            save_mask(img, os.path.join(out, f"{g}_mask.png"))
            print(f"BAKED {g} mask {w}x{h}", flush=True)
    manifest["masked"] = sorted(g for g in masked if g in baked)
    manifest["double"] = sorted(g for g in double if g in baked)

    # Export : les maillages cuits, sans matière (l'application pose les textures elle-même),
    # plus les repères (emplacements de livres, lampe…) et les deux caméras.
    for ob in bpy.data.objects:
        ob.select_set(False)
    for ob in baked.values():
        ob.data.materials.clear()
        ob.select_set(True)
    for ob in bpy.data.collections["room"].objects:
        if ob.get("marker"):
            ob.select_set(True)
    bpy.ops.export_scene.gltf(
        filepath=os.path.join(out, "room.glb"), export_format="GLB", use_selection=True,
        export_extras=True, export_cameras=True, export_lights=False, export_materials="NONE",
        export_normals=False, export_texcoords=True, export_yup=True, export_apply=True,
        export_animations=False)
    with open(os.path.join(out, "room.json"), "w") as f:
        json.dump(manifest, f, indent=1)
    print("EXPORTED", out, flush=True)
