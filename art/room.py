"""La pièce d'Immersive Reader, construite par script dans Blender.

    blender -b --factory-startup -P art/room.py -- preview <dossier>   aperçus des deux plans de caméra
    blender -b --factory-startup -P art/room.py -- bake <dossier>      cuisson de la lumière + export
                                                     (--only=desk,case : ne recuire que ces groupes)
    blender -b --factory-startup -P art/room.py -- save <fichier.blend> pour ouvrir la scène dans Blender

Tout est modélisé ici (aucun fichier à télécharger) : le bureau, l'étagère murale, la fenêtre, la
lampe, la tasse, le carnet, les plantes, les cadres… Les modèles BlendKit/Poly Haven pourront
remplacer ces objets plus tard : chaque objet porte un « groupe » de cuisson.

Unités : le mètre. Le dessus du bureau est à z = 0 et le livre posé est à l'origine. L'application
met cette scène à l'échelle (1 m = 5 unités, la hauteur d'une page valant 1).

LA LUMIÈRE EST CUITE : Cycles calcule une fois l'éclairage complet (soleil de fin de journée par la
fenêtre, puis lampe de bureau la nuit) et l'enregistre dans des textures. L'application n'a plus
qu'à afficher ces textures : un rendu « photo » qui ne coûte presque rien à la carte graphique.
Seuls les objets qui bougent (le livre, les livres de l'étagère) sont éclairés en direct.
"""
import math
import os
import random
import sys

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector

ARGS = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
MODE = ARGS[0] if ARGS else "preview"
OUT = os.path.abspath(ARGS[1] if len(ARGS) > 1 else "art/out")
QUICK = "--quick" in ARGS
rng = random.Random(7)

# Groupes de cuisson : chacun devient un seul maillage avec sa propre texture.
#   desk  : le plateau du bureau (là où le livre est posé : la plus fine)
#   props : les objets posés sur le bureau
#   case  : l'étagère murale et son décor
#   shell : les murs, le sol, la fenêtre, la chaise
BAKE_SIZE = {"desk": (4096, 2048), "props": (2048, 2048), "case": (4096, 4096), "shell": (2048, 2048), "plants": (2048, 2048), "ivy": (1024, 1024)}
# Le lierre a son propre groupe : ses milliers de petites feuilles (chacune un îlot avec sa marge)
# écrasaient le rangement de l'étagère, qui n'occupait plus qu'un coin de sa texture. Feuilles à une
# seule face : affichées des deux côtés.
DOUBLE = {"ivy"}
# L'étagère porte les modèles simplifiés (bougeoirs, service à thé…) : des milliers de petits îlots.
# Marge proportionnée (4 mm) au lieu de 8 pixels chacun, qui laissaient l'étagère dans un coin.
MARGINS = {"case": 0.004}
MASKED = {"plants"}   # groupes aux feuilles découpées : on cuit aussi un masque de transparence
NIGHT_DIV = 2   # la nuit, la lumière est douce : textures deux fois plus petites (cuites en grand puis réduites : moins de grain)

DESK = dict(x0=-0.86, x1=0.86, y0=-0.42, y1=0.40, t=0.045)
# Étagère : 5 travées de ~60 cm, rayons espacés de 27 cm (un manga de 20 cm en occupe les trois quarts).
CASE = dict(x0=-1.48, x1=1.48, y0=0.74, y1=1.06, z0=-0.75, z1=1.52, bays=5, side=0.028, board=0.024,
            levels=[-0.66, -0.39, -0.12, 0.15, 0.42, 0.69, 0.96, 1.23])
FLOOR = -0.75
# Direction dans laquelle voyage la lumière du soleil (de la fenêtre de gauche vers le fond de la pièce).
SUN_DIR = Vector((1.0, 0.55, -0.5)).normalized()
# Point du bureau que vise la lampe (juste à gauche du livre posé).
LAMP_AIM = Vector((-0.04, 0.02, 0.0))
CEIL = 1.95
WALL_L, WALL_R, WALL_B = -1.78, 1.95, 1.08


# ------------------------------------------------------------------------------------------------
# Matières
# ------------------------------------------------------------------------------------------------
def new_mat(name):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return m, nt, bsdf


def plain(name, color, rough=0.5, metal=0.0, spec=0.5):
    m, nt, b = new_mat(name)
    b.inputs["Base Color"].default_value = (*color, 1)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    return m


def hexc(h):
    """Couleur « #rrggbb » (sRGB) → linéaire, comme l'attend Blender."""
    h = h.lstrip("#")
    c = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple(v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in c)


def wood(name, dark, light, scale=34.0, axis="X", rough=0.42, stretch=12.0):
    """Bois : des veines (texture « vagues » déformée) étirées dans le sens du fil, plus des pores fins."""
    m, nt, b = new_mat(name)
    tc = nt.nodes.new("ShaderNodeTexCoord")
    mp = nt.nodes.new("ShaderNodeMapping")
    # Le fil suit l'axe donné : on écrase la texture dans cette direction.
    s = {"X": (1 / stretch, 1, 1), "Y": (1, 1 / stretch, 1), "Z": (1, 1, 1 / stretch)}[axis]
    mp.inputs["Scale"].default_value = s
    nt.links.new(tc.outputs["Object"], mp.inputs["Vector"])
    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = scale
    noise.inputs["Detail"].default_value = 6
    noise.inputs["Distortion"].default_value = 1.2
    nt.links.new(mp.outputs["Vector"], noise.inputs["Vector"])
    wave = nt.nodes.new("ShaderNodeTexWave")
    wave.wave_type = "RINGS"
    wave.inputs["Scale"].default_value = scale * 0.12
    wave.inputs["Distortion"].default_value = 14
    wave.inputs["Detail"].default_value = 4
    wave.inputs["Detail Scale"].default_value = 2.5
    nt.links.new(mp.outputs["Vector"], wave.inputs["Vector"])
    mix = nt.nodes.new("ShaderNodeMix")
    mix.data_type = "FLOAT"
    mix.inputs["Factor"].default_value = 0.35
    nt.links.new(noise.outputs["Fac"], mix.inputs["A"])
    nt.links.new(wave.outputs["Fac"], mix.inputs["B"])
    ramp = nt.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].position = 0.15
    ramp.color_ramp.elements[0].color = (*dark, 1)
    ramp.color_ramp.elements[1].position = 0.95
    ramp.color_ramp.elements[1].color = (*light, 1)
    nt.links.new(mix.outputs["Result"], ramp.inputs["Fac"])
    # Pores : un bruit très fin et très étiré qui assombrit légèrement.
    pores = nt.nodes.new("ShaderNodeTexNoise")
    pores.inputs["Scale"].default_value = scale * 9
    pores.inputs["Detail"].default_value = 2
    nt.links.new(mp.outputs["Vector"], pores.inputs["Vector"])
    dim = nt.nodes.new("ShaderNodeMix")
    dim.data_type = "RGBA"
    dim.blend_type = "MULTIPLY"
    dim.inputs["Factor"].default_value = 0.18
    nt.links.new(ramp.outputs["Color"], dim.inputs["A"])
    nt.links.new(pores.outputs["Fac"], dim.inputs["B"])
    nt.links.new(dim.outputs["Result"], b.inputs["Base Color"])
    b.inputs["Roughness"].default_value = rough
    return m


def speckled(name, base, speck, rough=0.35, scale=180):
    """Céramique mouchetée (la tasse) : de petits points sombres sur un fond clair."""
    m, nt, b = new_mat(name)
    tc = nt.nodes.new("ShaderNodeTexCoord")
    v = nt.nodes.new("ShaderNodeTexVoronoi")
    v.inputs["Scale"].default_value = scale
    nt.links.new(tc.outputs["Object"], v.inputs["Vector"])
    ramp = nt.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].position = 0.06
    ramp.color_ramp.elements[0].color = (*speck, 1)
    ramp.color_ramp.elements[1].position = 0.1
    ramp.color_ramp.elements[1].color = (*base, 1)
    nt.links.new(v.outputs["Distance"], ramp.inputs["Fac"])
    nt.links.new(ramp.outputs["Color"], b.inputs["Base Color"])
    b.inputs["Roughness"].default_value = rough
    return m


def noisy(name, a, b_, scale=6, rough=0.8, detail=4):
    """Matière à taches douces entre deux couleurs (plâtre, tapis, terre, boîtes)."""
    m, nt, b = new_mat(name)
    tc = nt.nodes.new("ShaderNodeTexCoord")
    n = nt.nodes.new("ShaderNodeTexNoise")
    n.inputs["Scale"].default_value = scale
    n.inputs["Detail"].default_value = detail
    nt.links.new(tc.outputs["Object"], n.inputs["Vector"])
    ramp = nt.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].color = (*a, 1)
    ramp.color_ramp.elements[1].color = (*b_, 1)
    nt.links.new(n.outputs["Fac"], ramp.inputs["Fac"])
    nt.links.new(ramp.outputs["Color"], b.inputs["Base Color"])
    b.inputs["Roughness"].default_value = rough
    return m


def lined_paper(name):
    """Page de carnet : papier crème avec de fines lignes bleutées."""
    m, nt, b = new_mat(name)
    tc = nt.nodes.new("ShaderNodeTexCoord")
    w = nt.nodes.new("ShaderNodeTexWave")
    w.wave_type = "BANDS"
    w.bands_direction = "Y"
    w.inputs["Scale"].default_value = 90
    w.inputs["Distortion"].default_value = 0
    nt.links.new(tc.outputs["Object"], w.inputs["Vector"])
    ramp = nt.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.interpolation = "CONSTANT"
    ramp.color_ramp.elements[0].color = (*hexc("#efe7d6"), 1)
    ramp.color_ramp.elements[1].position = 0.96
    ramp.color_ramp.elements[1].color = (*hexc("#b9b6ad"), 1)
    nt.links.new(w.outputs["Fac"], ramp.inputs["Fac"])
    nt.links.new(ramp.outputs["Color"], b.inputs["Base Color"])
    b.inputs["Roughness"].default_value = 0.85
    return m


def landscape(name, sky, hill, ground):
    """Petite peinture de paysage pour les cadres : ciel en dégradé, collines en bruit."""
    m, nt, b = new_mat(name)
    tc = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(tc.outputs["Generated"], sep.inputs["Vector"])
    n = nt.nodes.new("ShaderNodeTexNoise")
    n.inputs["Scale"].default_value = 3
    n.inputs["Detail"].default_value = 3
    nt.links.new(tc.outputs["Generated"], n.inputs["Vector"])
    add = nt.nodes.new("ShaderNodeMath")
    add.operation = "ADD"
    nt.links.new(sep.outputs["Z"], add.inputs[0])
    nt.links.new(n.outputs["Fac"], add.inputs[1])
    add.inputs[1].default_value = 0
    ramp = nt.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.interpolation = "CONSTANT"
    e = ramp.color_ramp.elements
    e[0].color = (*ground, 1)
    e[1].position = 0.95
    e[1].color = (*sky, 1)
    mid = e.new(0.8)
    mid.color = (*hill, 1)
    nt.links.new(add.outputs["Value"], ramp.inputs["Fac"])
    nt.links.new(ramp.outputs["Color"], b.inputs["Base Color"])
    b.inputs["Roughness"].default_value = 0.9
    return m


# ------------------------------------------------------------------------------------------------
# Géométrie
# ------------------------------------------------------------------------------------------------
COLL = None


def link(obj, group):
    COLL.objects.link(obj)
    obj["bake"] = group
    return obj


def box(name, x0, x1, y0, y1, z0, z1, mat, group, bevel=0.0, hide=()):
    """Pavé aligné sur les axes, de (x0, y0, z0) à (x1, y1, z1), avec un léger chanfrein éventuel.
    hide : faces jamais vues, retirées pour ne pas gaspiller de place dans la texture cuite
    ('-z' : dessous, '+y' : dos contre le mur…)."""
    me = bpy.data.meshes.new(name)
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        v.co.x = x0 + (v.co.x + 0.5) * (x1 - x0)
        v.co.y = y0 + (v.co.y + 0.5) * (y1 - y0)
        v.co.z = z0 + (v.co.z + 0.5) * (z1 - z0)
    if bevel > 0:
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=2, affect="EDGES", profile=0.5)
    axes = {"-z": Vector((0, 0, -1)), "+z": Vector((0, 0, 1)), "+y": Vector((0, 1, 0)), "-y": Vector((0, -1, 0)), "-x": Vector((-1, 0, 0)), "+x": Vector((1, 0, 0))}
    gone = [f for f in bm.faces if any(f.normal.dot(axes[h]) > 0.99 for h in hide)]
    if gone:
        bmesh.ops.delete(bm, geom=gone, context="FACES")
    bm.to_mesh(me)
    bm.free()
    me.materials.append(mat)
    ob = bpy.data.objects.new(name, me)
    return link(ob, group)


def lathe(name, profile, mat, group, segs=48, at=(0, 0, 0)):
    """Objet de révolution : le profil [(rayon, hauteur)…] tourne autour de l'axe vertical."""
    me = bpy.data.meshes.new(name)
    bm = bmesh.new()
    rings = []
    for r, z in profile:
        ring = []
        for i in range(segs):
            a = 2 * math.pi * i / segs
            ring.append(bm.verts.new((at[0] + r * math.cos(a), at[1] + r * math.sin(a), at[2] + z)))
        rings.append(ring)
    for k in range(len(rings) - 1):
        for i in range(segs):
            j = (i + 1) % segs
            bm.faces.new((rings[k][i], rings[k][j], rings[k + 1][j], rings[k + 1][i]))
    # Fonds : on ferme les extrémités dont le rayon n'est pas nul.
    for ring, flip in ((rings[0], True), (rings[-1], False)):
        if profile[0 if flip else -1][0] > 1e-4:
            f = bm.faces.new(ring[::-1] if flip else ring)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(me)
    bm.free()
    for p in me.polygons:
        p.use_smooth = True
    me.materials.append(mat)
    return link(bpy.data.objects.new(name, me), group)


def cylinder(name, a, b, r, mat, group, segs=24):
    """Cylindre de rayon r entre les points a et b."""
    a, b = Vector(a), Vector(b)
    d = b - a
    me = bpy.data.meshes.new(name)
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=segs, radius1=r, radius2=r, depth=d.length)
    bm.to_mesh(me)
    bm.free()
    for p in me.polygons:
        p.use_smooth = True
    me.materials.append(mat)
    ob = bpy.data.objects.new(name, me)
    ob.matrix_world = Matrix.Translation((a + b) / 2) @ d.to_track_quat("Z", "Y").to_matrix().to_4x4()
    return link(ob, group)


def leaf_mesh(bm, at, normal, size, tilt):
    """Une feuille de lierre : un petit losange arrondi orienté selon `normal`."""
    q = Vector(normal).to_track_quat("Z", "Y")
    rot = q.to_matrix() @ Euler((0, 0, tilt)).to_matrix()
    pts = [(0, -0.5), (0.42, -0.1), (0.36, 0.3), (0, 0.55), (-0.36, 0.3), (-0.42, -0.1)]
    vs = [bm.verts.new(Vector(at) + rot @ Vector((x * size, y * size, (0.12 - abs(x)) * size * 0.3))) for x, y in pts]
    bm.faces.new(vs)


def ivy(name, origin, strands, length, mat, group, spread=0.25, droop=1.0):
    """Lierre retombant : des tiges qui pendent depuis `origin`, couvertes de feuilles."""
    me = bpy.data.meshes.new(name)
    bm = bmesh.new()
    for s in range(strands):
        ang = rng.uniform(0, 2 * math.pi)
        p = Vector(origin) + Vector((math.cos(ang), math.sin(ang), 0)) * rng.uniform(0.02, 0.06)
        d = Vector((math.cos(ang) * spread, math.sin(ang) * spread, -droop)).normalized()
        L = length * rng.uniform(0.5, 1.0)
        n = int(L / 0.025)
        for i in range(n):
            d = (d + Vector((rng.uniform(-.25, .25), rng.uniform(-.25, .25), -0.15 * droop))).normalized()
            p = p + d * 0.025
            for side in (-1, 1):
                nrm = Vector((rng.uniform(-1, 1), -1 + rng.uniform(-.3, .3), rng.uniform(-.2, .6))).normalized()
                off = d.cross(Vector((0, 0, 1))).normalized() * 0.012 * side if d.cross(Vector((0, 0, 1))).length > 1e-3 else Vector((0.012 * side, 0, 0))
                leaf_mesh(bm, p + off, nrm, rng.uniform(0.022, 0.034) * (1 - 0.4 * i / n), rng.uniform(-.6, .6))
    bm.to_mesh(me)
    bm.free()
    me.materials.append(mat)
    return link(bpy.data.objects.new(name, me), group)


def book_block(name, x, y, z, w, d, h, cover, pages, group, rot=0.0, lying=False):
    """Un livre de décor : couverture (plats + dos) autour d'un bloc de pages.
    (x, y, z) : coin bas-gauche-avant ; w : épaisseur, d : profondeur, h : hauteur (debout)."""
    me = bpy.data.meshes.new(name)
    bm = bmesh.new()
    c = 0.003   # épaisseur du carton
    parts = [((0, c), (0, d), (0, h), 0), ((w - c, w), (0, d), (0, h), 0), ((0, w), (0, c * 1.2), (0, h), 0), ((c, w - c), (c, d - 0.002), (0.003, h - 0.003), 1)]
    for (ax0, ax1), (ay0, ay1), (az0, az1), mi in parts:
        r = bmesh.ops.create_cube(bm, size=1.0)
        for v in r["verts"]:
            v.co.x = ax0 + (v.co.x + 0.5) * (ax1 - ax0)
            v.co.y = ay0 + (v.co.y + 0.5) * (ay1 - ay0)
            v.co.z = az0 + (v.co.z + 0.5) * (az1 - az0)
        for f in {f for v in r["verts"] for f in v.link_faces}:
            f.material_index = mi
    bm.to_mesh(me)
    bm.free()
    me.materials.append(cover)
    me.materials.append(pages)
    ob = bpy.data.objects.new(name, me)
    if lying:   # couché sur le plat, dos vers l'avant
        ob.matrix_world = Matrix.Translation((x, y, z + w)) @ Matrix.Rotation(rot, 4, "Z") @ Matrix.Rotation(math.pi / 2, 4, "Y")
    else:
        ob.matrix_world = Matrix.Translation((x, y, z)) @ Matrix.Rotation(rot, 4, "Z")
    return link(ob, group)


def empty(name, loc, props=None, size=0.05, rot=(0, 0, 0)):
    ob = bpy.data.objects.new(name, None)
    ob.empty_display_size = size
    ob.location = loc
    ob.rotation_euler = rot
    for k, v in (props or {}).items():
        ob[k] = v
    COLL.objects.link(ob)
    ob["marker"] = True
    return ob


# ------------------------------------------------------------------------------------------------
# Modèles Poly Haven (CC0), téléchargés par scripts/fetch-polyhaven.py dans art/assets/polyhaven.
# S'ils manquent, la pièce garde ses objets modélisés par calcul.
# ------------------------------------------------------------------------------------------------
ASSETS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets", "polyhaven")
# Simplification à l'import (part des faces gardées) : ces objets sont petits à l'écran.
DECIMATE = {"wooden_candlestick": 0.12, "book_encyclopedia_set_01": 0.35, "brass_vase_01": 0.35, "tea_set_01": 0.4,
            "fancy_picture_frame_02": 0.3, "potted_plant_01": 0.5, "potted_plant_02": 0.6}
_templates = {}


def has_alpha(mat):
    b = mat.node_tree.nodes.get("Principled BSDF") if mat and mat.use_nodes else None
    return bool(b and b.inputs["Alpha"].is_linked)


def template(name):
    """Importe un modèle une seule fois, réuni en un objet, simplifié, hors scène (il sert de patron)."""
    if name in _templates:
        return _templates[name]
    d = os.path.join(ASSETS, name)
    files = [f for f in os.listdir(d) if f.endswith(".gltf")] if os.path.isdir(d) else []
    if not files:
        _templates[name] = None
        return None
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=os.path.join(d, files[0]))
    new = [o for o in bpy.data.objects if o not in before]
    meshes = [o for o in new if o.type == "MESH"]
    bpy.ops.object.select_all(action="DESELECT")
    for o in meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    bpy.ops.object.parent_clear(type="CLEAR_KEEP_TRANSFORM")
    for o in new:
        if o.type != "MESH":
            bpy.data.objects.remove(o)
    ratio = DECIMATE.get(name)
    if ratio:
        for o in meshes:
            # Les feuilles en « cartes » transparentes ne supportent pas la simplification.
            if any(has_alpha(sl.material) for sl in o.material_slots):
                continue
            m = o.modifiers.new("decimate", "DECIMATE")
            m.ratio = ratio
            bpy.context.view_layer.objects.active = o
            bpy.ops.object.modifier_apply(modifier=m.name)
    bpy.ops.object.select_all(action="DESELECT")
    for o in meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    if len(meshes) > 1:
        bpy.ops.object.join()
    t = bpy.context.view_layer.objects.active
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    for c in list(t.users_collection):
        c.objects.unlink(t)
    pts = [Vector(c) for c in t.bound_box]
    _templates[name] = (t, Vector([min(p[i] for p in pts) for i in range(3)]), Vector([max(p[i] for p in pts) for i in range(3)]))
    return _templates[name]


def place(name, at, group, height=None, width=None, rot=0.0, tilt=0.0):
    """Pose une copie du modèle, sa base au point `at` (centrée en x et y), à la hauteur ou à la
    largeur voulue. Renvoie None si le modèle n'est pas disponible."""
    tpl = template(name)
    if tpl is None:
        return None
    t, mn, mx = tpl
    size = mx - mn
    k = height / size.z if height else width / size.x
    ob = t.copy()
    ob.data = t.data.copy()
    centre = Vector(((mn.x + mx.x) / 2, (mn.y + mx.y) / 2, mn.z))
    ob.matrix_world = Matrix.Translation(at) @ Matrix.Rotation(rot, 4, "Z") @ Matrix.Rotation(tilt, 4, "X") @ Matrix.Scale(k, 4) @ Matrix.Translation(-centre)
    if any(has_alpha(sl.material) for sl in ob.material_slots):
        group = "plants"   # feuilles découpées : groupe à part, cuit avec un masque de transparence
    return link(ob, group)


# ------------------------------------------------------------------------------------------------
# La scène
# ------------------------------------------------------------------------------------------------
def build():
    global COLL
    bpy.ops.wm.read_factory_settings(use_empty=True)
    COLL = bpy.data.collections.new("room")
    bpy.context.scene.collection.children.link(COLL)

    walnut = wood("walnut", hexc("#2e180c"), hexc("#6a3f24"), axis="X")
    walnut_case = wood("walnut_case", hexc("#22130b"), hexc("#5a3520"), scale=40, axis="Z")
    walnut_board = wood("walnut_board", hexc("#22130b"), hexc("#5a3520"), scale=40, axis="X")
    floor_wood = wood("floor", hexc("#33200f"), hexc("#7a5234"), scale=16, axis="Y", rough=0.5, stretch=20)
    plaster = noisy("plaster", hexc("#d9ccb6"), hexc("#e8dfcd"), scale=4, rough=0.9)
    case_back = noisy("case_back", hexc("#2a1810"), hexc("#3b2216"), scale=8, rough=0.8)
    ceramic = speckled("ceramic", hexc("#ece6da"), hexc("#6a5f52"))
    coffee = plain("coffee", hexc("#1f120a"), rough=0.12)
    brass = plain("brass", hexc("#9c7a4c"), rough=0.36, metal=1.0)
    brass_dark = plain("brass_dark", hexc("#7a5a2a"), rough=0.4, metal=1.0)
    paper = lined_paper("notebook_paper")
    leather = plain("leather", hexc("#3a2a1c"), rough=0.6)
    pen_black = plain("pen_black", hexc("#0f1412"), rough=0.15)
    gold = plain("gold", hexc("#d4ad62"), rough=0.25, metal=1.0)
    page_edge = plain("page_edge", hexc("#e6dcc4"), rough=0.9)
    leaf = plain("leaf", hexc("#3d6b2c"), rough=0.55)
    leaf2 = plain("leaf_dark", hexc("#284d1f"), rough=0.55)
    terracotta = noisy("pot", hexc("#d8d2c6"), hexc("#bfb8aa"), scale=30, rough=0.7)
    soil = plain("soil", hexc("#2a1d14"), rough=1.0)
    box_mat = noisy("box", hexc("#1c2230"), hexc("#3a3f52"), scale=60, rough=0.5)
    rug = noisy("rug", hexc("#5a1f17"), hexc("#a8673f"), scale=14, rough=1.0, detail=8)
    frame_wood = plain("frame_wood", hexc("#3a2414"), rough=0.5)
    window_paint = plain("window_paint", hexc("#4a2e1c"), rough=0.5)
    paintings = [landscape("painting_a", hexc("#b89a70"), hexc("#55635e"), hexc("#34403a")),
                 landscape("painting_b", hexc("#8e9ea6"), hexc("#5d6b66"), hexc("#3a4740"))]
    covers = [plain(f"cover_{i}", hexc(c), rough=0.55) for i, c in enumerate(
        ["#2f4a3f", "#7a2f24", "#24324a", "#c9b994", "#3d2a1e", "#6b5a3a", "#1d1d22", "#8a4a2a", "#55663f", "#a39a86"])]
    card = plain("card", hexc("#efe6d2"), rough=0.9)

    # --- La pièce ---
    box("floor", WALL_L, WALL_R, -3.2, WALL_B, FLOOR - 0.05, FLOOR, floor_wood, "shell")
    box("ceiling", WALL_L, WALL_R, -3.2, WALL_B, CEIL, CEIL + 0.05, plaster, "shell")
    box("wall_back", WALL_L, WALL_R, WALL_B, WALL_B + 0.05, FLOOR, CEIL, plaster, "shell")
    box("wall_right", WALL_R, WALL_R + 0.05, -3.2, WALL_B, FLOOR, CEIL, plaster, "shell")
    box("wall_front", WALL_L, WALL_R, -3.25, -3.2, FLOOR, CEIL, plaster, "shell")
    # Mur gauche percé d'une fenêtre (de y = -1.25 à 0.45, de z = -0.05 à 1.55).
    wy0, wy1, wz0, wz1 = -1.25, 0.45, -0.05, 1.55
    box("wall_left_a", WALL_L - 0.05, WALL_L, -3.2, wy0, FLOOR, CEIL, plaster, "shell")
    box("wall_left_b", WALL_L - 0.05, WALL_L, wy1, WALL_B, FLOOR, CEIL, plaster, "shell")
    box("wall_left_c", WALL_L - 0.05, WALL_L, wy0, wy1, FLOOR, wz0, plaster, "shell")
    box("wall_left_d", WALL_L - 0.05, WALL_L, wy0, wy1, wz1, CEIL, plaster, "shell")
    # Châssis : cadre, meneaux et petits bois (ils dessinent les rayures de lumière sur le bureau).
    fw = 0.05
    box("win_sill", WALL_L - 0.06, WALL_L + 0.12, wy0 - 0.04, wy1 + 0.04, wz0 - 0.03, wz0, window_paint, "shell")
    for i in range(4):
        y = wy0 + (wy1 - wy0) * i / 3
        box(f"win_mullion_{i}", WALL_L - 0.05, WALL_L + 0.02, y - fw / 2, y + fw / 2, wz0, wz1, window_paint, "shell")
    for k in range(4):
        z = wz0 + (wz1 - wz0) * k / 3
        box(f"win_rail_{k}", WALL_L - 0.05, WALL_L + 0.02, wy0, wy1, z - fw / 2, z + fw / 2, window_paint, "shell")
    box("rug", -1.0, 1.1, -1.9, -0.2, FLOOR, FLOOR + 0.008, rug, "shell")

    # --- Le bureau ---
    D = DESK
    box("desk_top", D["x0"], D["x1"], D["y0"], D["y1"], -D["t"], 0.0, walnut, "desk", bevel=0.004, hide=("-z",))
    box("desk_apron", D["x0"] + 0.03, D["x1"] - 0.03, D["y0"] + 0.03, D["y1"] - 0.03, -0.14, -D["t"], walnut, "shell")
    for sx in (D["x0"] + 0.04, D["x1"] - 0.09):
        for sy in (D["y0"] + 0.04, D["y1"] - 0.09):
            box("desk_leg", sx, sx + 0.05, sy, sy + 0.05, FLOOR, -0.14, walnut, "shell")
    # Chaise devant le bureau (vue depuis la bibliothèque).
    procedural_chair(0.05, -0.78, walnut)

    # --- Sur le bureau ---
    # Tasse de café sur un sous-verre, à gauche du livre.
    mx, my = -0.36, 0.1
    lathe("coaster", [(0.0, 0.0), (0.055, 0.0), (0.058, 0.004), (0.058, 0.008), (0.0, 0.008)], walnut, "props", at=(mx, my, 0))
    lathe("mug", [(0.0, 0.008), (0.036, 0.008), (0.041, 0.014), (0.043, 0.09), (0.04, 0.092), (0.037, 0.02), (0.0, 0.02)], ceramic, "props", at=(mx, my, 0))
    lathe("coffee", [(0.0, 0.074), (0.038, 0.074)], coffee, "props", at=(mx, my, 0))
    handle = bpy.data.objects.new("mug_handle", bpy.data.meshes.new("mug_handle"))
    bm = bmesh.new()
    segs, rings = 24, 10
    R, r = 0.026, 0.0065
    verts = []
    for i in range(segs + 1):
        a = -math.pi * 0.62 + math.pi * 1.24 * i / segs
        row = []
        for j in range(rings):
            b = 2 * math.pi * j / rings
            p = Vector(((R + r * math.cos(b)) * math.cos(a), r * math.sin(b), (R + r * math.cos(b)) * math.sin(a)))
            row.append(bm.verts.new(p))
        verts.append(row)
    for i in range(segs):
        for j in range(rings):
            k = (j + 1) % rings
            bm.faces.new((verts[i][j], verts[i][k], verts[i + 1][k], verts[i + 1][j]))
    bm.to_mesh(handle.data)
    bm.free()
    for p in handle.data.polygons:
        p.use_smooth = True
    handle.data.materials.append(ceramic)
    handle.matrix_world = Matrix.Translation((mx - 0.045, my, 0.052)) @ Matrix.Rotation(math.pi, 4, "Z")
    link(handle, "props")

    # Carnet ouvert et stylo, devant la tasse.
    nx, ny, nrot = -0.4, -0.22, 0.16
    nb = Matrix.Translation((nx, ny, 0)) @ Matrix.Rotation(nrot, 4, "Z")
    for k, (x0, x1) in enumerate(((-0.17, 0.0), (0.0, 0.17))):
        o = box(f"notebook_cover_{k}", x0 - 0.006, x1 + 0.006, -0.115, 0.115, 0.0, 0.004, leather, "props")
        o.matrix_world = nb
        p = box(f"notebook_pages_{k}", x0, x1, -0.11, 0.11, 0.004, 0.012 - 0.003 * abs(x0 + x1) / 0.17, paper, "props")
        p.matrix_world = nb
    pen = cylinder("pen", (nx - 0.08, ny - 0.17, 0.006), (nx + 0.08, ny - 0.07, 0.006), 0.0055, pen_black, "props")
    cylinder("pen_band", (nx - 0.005, ny - 0.123, 0.006), (nx + 0.008, ny - 0.115, 0.006), 0.0058, gold, "props")
    cylinder("pen_clip", (nx + 0.02, ny - 0.105, 0.0115), (nx + 0.07, ny - 0.074, 0.0115), 0.0012, gold, "props")

    # Lampe de bureau en laiton, en haut à droite.
    lx, ly = 0.46, 0.24
    lathe("lamp_base", [(0.0, 0.0), (0.075, 0.0), (0.078, 0.006), (0.06, 0.02), (0.012, 0.026), (0.0, 0.026)], brass, "props", at=(lx, ly, 0))
    cylinder("lamp_stem", (lx, ly, 0.02), (lx, ly, 0.42), 0.007, brass, "props")
    head = Vector((lx - 0.16, ly - 0.1, 0.40))
    cylinder("lamp_arm", (lx, ly, 0.42), head + Vector((0.02, 0.012, 0.02)), 0.006, brass, "props")
    shade = lathe("lamp_shade", [(0.012, 0.0), (0.03, -0.01), (0.07, -0.08), (0.095, -0.125), (0.093, -0.127), (0.068, -0.083), (0.028, -0.014), (0.0, -0.012)], brass, "props")
    # L'abat-jour est tourné vers le livre : c'est son ouverture qui dessine la flaque de lumière.
    shade.matrix_world = Matrix.Translation(head) @ (LAMP_AIM - head).to_track_quat("-Z", "Y").to_matrix().to_4x4()
    bulb_at = shade.matrix_world @ Vector((0, 0, -0.06))
    empty("lamp_head", bulb_at)
    empty("lamp_aim", LAMP_AIM)

    # Plateau en bois avec un marque-page doré, à droite du livre.
    tx, ty = 0.46, -0.02
    box("tray", tx - 0.06, tx + 0.06, ty - 0.09, ty + 0.09, 0.0, 0.006, walnut, "props", bevel=0.002)
    for (x0, x1, y0, y1) in ((-0.06, 0.06, -0.09, -0.082), (-0.06, 0.06, 0.082, 0.09), (-0.06, -0.052, -0.09, 0.09), (0.052, 0.06, -0.09, 0.09)):
        box("tray_rim", tx + x0, tx + x1, ty + y0, ty + y1, 0.006, 0.013, walnut, "props")
    bm_ = box("bookmark", tx - 0.012, tx + 0.012, ty - 0.06, ty + 0.045, 0.006, 0.0075, gold, "props")
    bm_.matrix_world = Matrix.Translation((tx, ty, 0)) @ Matrix.Rotation(0.18, 4, "Z") @ Matrix.Translation((-tx, -ty, 0))

    # --- L'étagère murale ---
    C = CASE
    bay_w = (C["x1"] - C["x0"]) / C["bays"]
    box("case_back", C["x0"], C["x1"], C["y1"] - 0.012, C["y1"], C["z0"], C["z1"], case_back, "case", hide=("+y", "-z", "+z", "-x", "+x"))
    for i in range(C["bays"] + 1):
        x = C["x0"] + i * bay_w
        box(f"case_side_{i}", x - C["side"] / 2, x + C["side"] / 2, C["y0"], C["y1"], C["z0"], C["z1"], walnut_case, "case", bevel=0.003)
    box("case_top", C["x0"] - 0.03, C["x1"] + 0.03, C["y0"] - 0.03, C["y1"], C["z1"], C["z1"] + 0.04, walnut_board, "case", bevel=0.004)
    box("case_plinth", C["x0"], C["x1"], C["y0"] + 0.01, C["y1"], C["z0"], C["levels"][0] - C["board"], walnut_board, "case")
    for k, z in enumerate(C["levels"]):
        box(f"case_shelf_{k}", C["x0"], C["x1"], C["y0"], C["y1"] - 0.012, z - C["board"], z, walnut_board, "case", bevel=0.002, hide=("+y",))

    # Le décor de l'étagère occupe des emplacements choisis ; le reste des rayons accueille les
    # livres de la bibliothèque (emplacements « slot » lus par l'application).
    # decor[(rayon, travée)] = [(début, fin, quoi)] en fraction de la largeur de la travée.
    decor = {
        (7, 0): [(0.1, 0.6, "plant")],
        (7, 1): [(0.15, 0.75, "frame_a")],
        (7, 2): [(0.0, 0.95, "books")],
        (7, 3): [(0.2, 0.8, "frame_b")],
        (7, 4): [(0.1, 0.45, "brass"), (0.55, 0.95, "vase")],
        (6, 0): [(0.0, 0.45, "candle"), (0.55, 1.0, "frame_b")],
        (6, 4): [(0.0, 0.95, "tea")],
        (5, 0): [(0.0, 0.4, "plant")],
        (5, 4): [(0.55, 1.0, "vase")],
        (4, 0): [(0.0, 0.95, "books")],
        (3, 4): [(0.0, 0.5, "frame_a")],
        (3, 0): [(0.0, 0.45, "brass")],
        (2, 2): [(0.6, 1.0, "stack")],
        (2, 0): [(0.0, 0.95, "books")],
        # Dans les travées du milieu (celles que montre la vue « étagère »), entre les livres.
        (6, 1): [(0.0, 0.42, "frame_a"), (0.72, 1.0, "vase")],
        (6, 2): [(0.62, 1.0, "brass")],
        (6, 3): [(0.0, 0.95, "tea")],
        (5, 1): [(0.0, 0.3, "candle")],
        (5, 3): [(0.58, 1.0, "frame_b")],
        (4, 3): [(0.74, 1.0, "vase")],
        (3, 1): [(0.0, 0.35, "books")],
        (3, 2): [(0.72, 1.0, "candle")],
        (1, 4): [(0.4, 0.9, "plant")],
        (1, 1): [(0.0, 0.5, "box")],
        (0, 3): [(0.0, 0.95, "books")],
    }
    top_z = C["z1"] + 0.04
    slots = []
    for row, z in enumerate(C["levels"]):
        for bay in range(C["bays"]):
            bx0 = C["x0"] + bay * bay_w + C["side"] / 2 + 0.005
            bx1 = C["x0"] + (bay + 1) * bay_w - C["side"] / 2 - 0.005
            items = sorted(decor.get((row, bay), []))
            free = []
            cur = 0.0
            for f0, f1, what in items:
                if f0 > cur + 0.02:
                    free.append((cur, f0))
                cur = max(cur, f1)
                place_decor(what, bx0 + f0 * (bx1 - bx0), bx0 + f1 * (bx1 - bx0), z, C, locals())
            if cur < 0.98:
                free.append((cur, 1.0))
            if row == len(C["levels"]) - 1:
                continue   # le rayon du haut est réservé au décor
            for f0, f1 in free:
                x0 = bx0 + f0 * (bx1 - bx0)
                x1 = bx0 + f1 * (bx1 - bx0)
                clear = (C["levels"][row + 1] - C["board"] - z) if row + 1 < len(C["levels"]) else 0.3
                slots.append(empty(f"slot_{row}_{bay}_{len(slots)}", (x0, C["y0"] + 0.02, z), {"width": x1 - x0, "depth": C["y1"] - C["y0"] - 0.04, "height": clear, "row": row, "bay": bay}))
    # Sur le dessus de l'étagère : lierre retombant et une pile de livres.
    lathe("top_pot", [(0.0, 0.0), (0.06, 0.0), (0.075, 0.11), (0.07, 0.11), (0.0, 0.1)], terracotta, "case", at=(-1.2, 0.9, top_z))
    ivy("top_ivy", (-1.2, 0.86, top_z + 0.1), 9, 0.9, leaf, "ivy", spread=0.6, droop=0.7)
    ivy("top_ivy_b", (-1.18, 0.88, top_z + 0.1), 6, 0.5, leaf2, "ivy", spread=0.9, droop=0.3)
    for k in range(4):
        book_block(f"top_book_{k}", 0.9 + rng.uniform(-0.01, 0.01), 0.8, top_z + k * 0.032, 0.03, 0.2, 0.27, covers[(k * 3) % len(covers)], page_edge, "case", rot=rng.uniform(-0.08, 0.08), lying=True)

    # Une grande plante au sol près de la fenêtre, une autre sur le dessus de l'étagère.
    place("potted_plant_01", (-1.5, 0.45, FLOOR), "shell", height=1.25, rot=0.6)
    place("potted_plant_02", (1.15, 0.9, top_z), "case", height=0.36, rot=2.0)

    # Lierre suspendu au-dessus du bureau (coin haut gauche, comme une plante posée sur l'étagère).
    ivy("desk_ivy", (-1.25, 0.82, 0.99 + 0.12), 7, 0.6, leaf, "ivy", spread=0.5, droop=1.0)

    # Le livre factice : sert seulement aux aperçus (il n'est ni cuit ni exporté).
    if MODE == "preview":
        pb = box("preview_book", -0.07, 0.07, -0.1, 0.1, 0.0, 0.03, covers[2], "none")
        pb.matrix_world = Matrix.Rotation(-0.26, 4, "Z")

    # Repères pour l'application.
    empty("book_home", (0, 0, 0))
    empty("sun_from", tuple(-SUN_DIR))
    return slots


def procedural_chair(cx, cy, walnut):
    box("chair_seat", cx - 0.23, cx + 0.23, cy - 0.22, cy + 0.2, -0.3, -0.26, walnut, "shell", bevel=0.01)
    for sx in (-0.2, 0.17):
        for sy in (-0.19, 0.16):
            box("chair_leg", cx + sx, cx + sx + 0.035, cy + sy, cy + sy + 0.035, FLOOR, -0.3, walnut, "shell")
    for sx in (-0.2, 0.17):
        box("chair_post", cx + sx, cx + sx + 0.035, cy - 0.22, cy - 0.185, -0.26, 0.2, walnut, "shell")
    for k, z in enumerate((-0.02, 0.07, 0.16)):
        box(f"chair_slat_{k}", cx - 0.2, cx + 0.205, cy - 0.215, cy - 0.19, z, z + 0.045, walnut, "shell", bevel=0.005)


def place_decor(what, x0, x1, z, C, env):
    """Pose un objet de décor sur un rayon, entre x0 et x1 (mètres), sur le plateau de hauteur z."""
    g = "case"
    y_mid = (C["y0"] + C["y1"]) / 2 - 0.02
    mats = {m.name: m for m in bpy.data.materials}
    cx = (x0 + x1) / 2
    w = x1 - x0
    # D'abord les modèles Poly Haven, s'ils sont là ; sinon un objet modélisé par calcul.
    if what == "books" and place("book_encyclopedia_set_01", (cx, y_mid + 0.02, z), g, width=min(w - 0.03, 0.5)):
        return
    if what == "vase" and place("ceramic_vase_01", (cx, y_mid, z), g, height=0.17):
        return
    if what == "brass" and place("brass_vase_01", (cx, y_mid, z), g, height=0.2):
        return
    if what == "candle" and place("wooden_candlestick", (cx - 0.05, y_mid, z), g, height=0.15):
        place("wooden_candlestick", (cx + 0.06, y_mid + 0.03, z), g, height=0.11)
        return
    if what == "tea" and place("tea_set_01", (cx, y_mid, z), g, width=min(w - 0.04, 0.42), rot=0.1):
        return
    if what in ("frame_a", "frame_b"):
        name = "fancy_picture_frame_01" if what == "frame_a" else "fancy_picture_frame_02"
        # Cadre debout contre le fond du rayon, un peu incliné vers l'arrière.
        if place(name, (cx, C["y1"] - 0.05, z), g, height=0.2, tilt=-0.12):
            return
    if what in ("books", "vase", "brass", "candle", "tea"):
        what = "stack" if what == "books" else "box"
    if what == "plant":
        lathe(f"pot_{x0:.2f}", [(0.0, 0.0), (0.05, 0.0), (0.06, 0.1), (0.055, 0.1), (0.0, 0.09)], mats["pot"], g, at=(cx, y_mid, z))
        lathe(f"soil_{x0:.2f}", [(0.0, 0.088), (0.054, 0.088)], mats["soil"], g, at=(cx, y_mid, z))
        ivy(f"ivy_{x0:.2f}", (cx, y_mid - 0.02, z + 0.1), 6, 0.35, mats["leaf"], "ivy", spread=0.8, droop=0.6)
    elif what.startswith("frame"):
        w = min(0.24, x1 - x0)
        h = 0.2
        frame = box(f"frame_{x0:.2f}", cx - w / 2, cx + w / 2, 0, 0.018, 0, h, mats["frame_wood"], g, bevel=0.003)
        pic = box(f"picture_{x0:.2f}", cx - w / 2 + 0.022, cx + w / 2 - 0.022, -0.001, 0.0, 0.022, h - 0.022, mats["painting_a" if what.endswith("a") else "painting_b"], g)
        tilt = Matrix.Translation((0, C["y1"] - 0.06, z)) @ Matrix.Rotation(-0.18, 4, "X")
        frame.matrix_world = tilt
        pic.matrix_world = tilt
    elif what == "box":
        box(f"deco_box_{x0:.2f}", cx - 0.1, cx + 0.1, y_mid - 0.08, y_mid + 0.08, z, z + 0.1, mats["box"], g, bevel=0.004)
        box(f"deco_clasp_{x0:.2f}", cx - 0.012, cx + 0.012, y_mid - 0.082, y_mid - 0.079, z + 0.06, z + 0.09, mats["gold"], g)
    elif what == "stack":
        n = 5
        for k in range(n):
            book_block(f"stack_{x0:.2f}_{k}", x0 + 0.02 + rng.uniform(0, 0.02), C["y0"] + 0.03, z + k * 0.034, 0.032, 0.22, min(0.3, x1 - x0 - 0.04),
                       mats[f"cover_{rng.randrange(10)}"], mats["page_edge"], g, rot=rng.uniform(-0.06, 0.06), lying=True)


# ------------------------------------------------------------------------------------------------
# Lumières et caméras
# ------------------------------------------------------------------------------------------------
def lights(kind):
    """kind = 'day' : soleil couchant par la fenêtre ; 'night' : la lampe de bureau seule."""
    for ob in [o for o in bpy.data.objects if o.type == "LIGHT"]:
        bpy.data.objects.remove(ob)
    world = bpy.data.worlds.get("world") or bpy.data.worlds.new("world")
    bpy.context.scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes["Background"]
    if kind == "day":
        bg.inputs["Color"].default_value = (*hexc("#c9b49a"), 1)
        bg.inputs["Strength"].default_value = 0.42
        sun = bpy.data.lights.new("sun", "SUN")
        sun.energy = 6.0
        sun.color = hexc("#ffc78f")
        sun.angle = math.radians(1.2)
        ob = bpy.data.objects.new("sun", sun)
        # Le soleil entre par la fenêtre de gauche, bas sur l'horizon : il traverse la pièce vers la droite et le fond.
        ob.rotation_euler = (-SUN_DIR).to_track_quat("Z", "Y").to_euler()
        COLL.objects.link(ob)
        # Lumière du ciel par la fenêtre : grande source douce, un peu plus froide.
        sky = bpy.data.lights.new("sky", "AREA")
        sky.shape = "RECTANGLE"
        sky.size, sky.size_y = 1.7, 1.6
        sky.energy = 260
        sky.color = hexc("#f3e2cc")
        ob = bpy.data.objects.new("sky", sky)
        ob.location = (WALL_L - 0.3, -0.4, 0.75)
        ob.rotation_euler = Vector((1, 0, 0)).to_track_quat("-Z", "Y").to_euler()
        COLL.objects.link(ob)
    else:
        bg.inputs["Color"].default_value = (*hexc("#1a2233"), 1)
        bg.inputs["Strength"].default_value = 0.12
        head = bpy.data.objects["lamp_head"].location
        aim = LAMP_AIM   # la lampe éclaire le livre
        bulb = bpy.data.lights.new("bulb", "SPOT")
        bulb.energy = 45
        bulb.color = hexc("#ffb062")
        bulb.spot_size = math.radians(78)
        bulb.spot_blend = 0.75
        bulb.shadow_soft_size = 0.02
        ob = bpy.data.objects.new("bulb", bulb)
        ob.location = head
        ob.rotation_euler = (aim - head).to_track_quat("-Z", "Y").to_euler()
        COLL.objects.link(ob)
        # Un peu de lumière renvoyée vers le haut par l'abat-jour (le plafond n'est pas tout noir).
        glow = bpy.data.lights.new("glow", "POINT")
        glow.energy = 9
        glow.color = hexc("#ffa050")
        glow.shadow_soft_size = 0.05
        ob = bpy.data.objects.new("glow", glow)
        ob.location = head + Vector((0, 0, 0.09))
        COLL.objects.link(ob)
        moon = bpy.data.lights.new("moon", "AREA")
        moon.size, moon.size_y = 1.6, 1.5
        moon.energy = 60
        moon.color = hexc("#8aa4d6")
        ob = bpy.data.objects.new("moon", moon)
        ob.location = (WALL_L - 0.3, -0.4, 0.75)
        ob.rotation_euler = Vector((1, 0, 0)).to_track_quat("-Z", "Y").to_euler()
        COLL.objects.link(ob)


def camera(name, loc, target, lens):
    cam = bpy.data.cameras.new(name)
    cam.lens = lens
    cam.sensor_fit = "VERTICAL"
    cam.sensor_height = 24
    ob = bpy.data.objects.new(name, cam)
    ob.location = loc
    ob.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    COLL.objects.link(ob)
    ob["marker"] = True
    return ob


def cameras():
    # Accueil : penché sur le bureau, le livre au centre, l'étagère en haut de l'image (maquette « bureau »).
    camera("cam_home", (0.02, -0.5, 0.56), (0.02, 0.06, -0.02), 30)
    # Bibliothèque : debout face à l'étagère, le bureau et la chaise au premier plan (maquette « étagère »).
    camera("cam_shelf", (-0.05, -1.15, 0.92), (-0.05, 0.9, 0.62), 36)
    if MODE == "preview":   # vue d'ensemble, pour vérifier le décor (ni cuite ni exportée)
        camera("cam_overview", (0.1, -2.9, 0.75), (-0.1, 0.9, 0.35), 18)


# ------------------------------------------------------------------------------------------------
# Rendu des aperçus, cuisson, export
# ------------------------------------------------------------------------------------------------
def cycles(samples, gpu=True):
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.samples = samples
    sc.cycles.use_denoising = True
    if gpu:
        prefs = bpy.context.preferences.addons["cycles"].preferences
        for t in ("OPTIX", "CUDA"):
            try:
                prefs.compute_device_type = t
                prefs.refresh_devices()
                if any(d.type == t for d in prefs.devices):
                    for d in prefs.devices:
                        d.use = d.type == t
                    sc.cycles.device = "GPU"
                    break
            except TypeError:
                pass
    sc.view_settings.view_transform = "AgX"
    sc.view_settings.look = "AgX - Medium High Contrast"


def preview():
    cycles(48 if QUICK else 160)
    sc = bpy.context.scene
    sc.render.resolution_x, sc.render.resolution_y = 1480, 960
    os.makedirs(OUT, exist_ok=True)
    for kind in ("day", "night"):
        lights(kind)
        for cam in ("cam_home", "cam_shelf", "cam_overview"):
            sc.camera = bpy.data.objects[cam]
            sc.render.filepath = os.path.join(OUT, f"{cam}_{kind}.png")
            bpy.ops.render.render(write_still=True)
            print("PREVIEW", sc.render.filepath)


if __name__ == "__main__":
    build()
    cameras()
    if MODE == "preview":
        preview()
    elif MODE == "save":
        lights("day")
        bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(ARGS[1]))
    elif MODE == "bake":
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import bake   # art/bake.py
        only = next((a.split("=", 1)[1].split(",") for a in ARGS if a.startswith("--only=")), None)
        bake.run(OUT, BAKE_SIZE, NIGHT_DIV, lights, cycles, QUICK, only, MASKED, DOUBLE, MARGINS)
