#!/usr/bin/env python3
"""Lance une commande (Immersive Reader en mode auto-test) et mesure son arbre de processus.

  python3 -I scripts/measure.py --out DIR [--shots 3,6,9] -- commande args...

Pendant l'exécution, toutes les 200 ms : mémoire PSS (la mémoire partagée est répartie équitablement
entre les processus, donc la somme est juste) et temps CPU de tout l'arbre (processus principal,
WebKitWebProcess, GPU, réseau…). Captures de la fenêtre avec grim (Hyprland) aux secondes demandées.
Écrit DIR/measure.json et l'affiche.
"""
import argparse
import json
import os
import subprocess
import sys
import time

TICK = os.sysconf("SC_CLK_TCK")


def children_map():
    kids = {}
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        try:
            with open(f"/proc/{d}/stat") as f:
                st = f.read()
            ppid = int(st[st.rindex(")") + 2:].split()[1])
            kids.setdefault(ppid, []).append(int(d))
        except (OSError, ValueError):
            pass
    return kids


def tree(root):
    kids = children_map()
    out, todo = [], [root]
    while todo:
        p = todo.pop()
        out.append(p)
        todo.extend(kids.get(p, []))
    return out


def proc_info(pid):
    try:
        with open(f"/proc/{pid}/stat") as f:
            st = f.read()
        name = st[st.index("(") + 1:st.rindex(")")]
        fields = st[st.rindex(")") + 2:].split()
        cpu = (int(fields[11]) + int(fields[12])) / TICK
        pss = 0
        with open(f"/proc/{pid}/smaps_rollup") as f:
            for line in f:
                if line.startswith("Pss:"):
                    pss = int(line.split()[1])
                    break
        return name, cpu, pss
    except (OSError, ValueError, IndexError):
        return None


def find_client(pids):
    try:
        clients = json.loads(subprocess.run(["hyprctl", "clients", "-j"], capture_output=True, text=True, timeout=3).stdout)
    except Exception:
        return None
    return next((c for c in clients if c.get("pid") in pids), None)


def float_and_resize(client, size):
    """Met la fenêtre en flottant, à la taille demandée (« 1480x960 »), en haut à gauche (Hyprland, config Lua)."""
    w, h = size.split("x")
    win = "address:" + client["address"]
    for lua in (f"hl.dispatch(hl.dsp.window.float({{ action = 'enable', window = '{win}' }}))",
                f"hl.dispatch(hl.dsp.window.resize({{ x = {w}, y = {h}, exact = true, window = '{win}' }}))",
                f"hl.dispatch(hl.dsp.window.move({{ x = 40, y = 40, exact = true, window = '{win}' }}))"):
        subprocess.run(["hyprctl", "eval", lua], capture_output=True, timeout=3)


def window_geometry(pids):
    try:
        clients = json.loads(subprocess.run(["hyprctl", "clients", "-j"], capture_output=True, text=True, timeout=3).stdout)
    except Exception:
        return None
    for c in clients:
        if c.get("pid") in pids:
            (x, y), (w, h) = c["at"], c["size"]
            return f"{x},{y} {w}x{h}"
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--shots", default="")
    ap.add_argument("--timeout", type=float, default=90)
    ap.add_argument("--size", default="", help="taille de la fenêtre, ex. 1480x960 (Hyprland)")
    ap.add_argument("cmd", nargs=argparse.REMAINDER)
    a = ap.parse_args()
    cmd = a.cmd[1:] if a.cmd and a.cmd[0] == "--" else a.cmd
    os.makedirs(a.out, exist_ok=True)
    shots = sorted(float(s) for s in a.shots.split(",") if s)
    t0 = time.time()
    proc = subprocess.Popen(cmd, stdout=open(os.path.join(a.out, "stdout.log"), "w"), stderr=subprocess.STDOUT)
    peak_pss, cpu_seen, samples, names, pss_by = 0, {}, [], {}, {}
    sized = False
    while proc.poll() is None and time.time() - t0 < a.timeout:
        pids = tree(proc.pid)
        total = 0
        per = {}
        for p in pids:
            info = proc_info(p)
            if not info:
                continue
            name, cpu, pss = info
            names[p] = name
            cpu_seen[p] = max(cpu_seen.get(p, 0), cpu)
            total += pss
            per[name] = per.get(name, 0) + pss
        if total > peak_pss:
            peak_pss, pss_by = total, per
        el = time.time() - t0
        if a.size and not sized:
            c = find_client(set(pids))
            if c:
                float_and_resize(c, a.size)
                sized = True
        samples.append([round(el, 2), round(total / 1024, 1), round(sum(cpu_seen.values()), 2)])
        while shots and el >= shots[0]:
            g = window_geometry(set(pids))
            if g:
                subprocess.run(["grim", "-g", g, os.path.join(a.out, f"shot-{shots[0]:04.1f}s.png")], timeout=5)
            shots.pop(0)
        time.sleep(0.2)
    if proc.poll() is None:
        proc.kill()
    by_name = {}
    for p, c in cpu_seen.items():
        by_name[names.get(p, "?")] = round(by_name.get(names.get(p, "?"), 0) + c, 2)
    res = {
        "wall_s": round(time.time() - t0, 1),
        "exit": proc.returncode,
        "peak_pss_mb": round(peak_pss / 1024, 1),
        "cpu_s_total": round(sum(cpu_seen.values()), 2),
        "cpu_s_by_process": by_name,
        "pss_mb_by_process_at_peak": {k: round(v / 1024, 1) for k, v in pss_by.items()},
        "final_pss_mb": samples[-1][1] if samples else 0,
        "samples": samples,
    }
    with open(os.path.join(a.out, "measure.json"), "w") as f:
        json.dump(res, f, indent=1)
    short = dict(res)
    short.pop("samples")
    print(json.dumps(short, indent=1))


if __name__ == "__main__":
    sys.exit(main())
