#!/usr/bin/env python3
"""
process_sprites.py - turn AI-generated "pixel art" pictures into clean game sprites.

What it does for every picture in ../Photo:
  1. detects the real pixel-block grid (block size differs per picture, e.g. 32px or 22px)
  2. samples one colour per block (median of the block centre -> removes JPEG noise / soft edges)
  3. removes the magenta (#FF00FF) background + purple fringe + stray specks
  4. merges all sprites onto one shared colour palette
  5. trims, and writes 1-pixel-per-block RGBA PNGs + manifest.json into ../app/assets/sprites

Usage:  python tools/process_sprites.py [--colors 48] [--preview]
Needs:  pip install pillow numpy
"""
import argparse
import json
from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
PHOTO = ROOT / "Photo"
OUT = ROOT / "app" / "assets" / "sprites"

# name, file, group, tile index inside a horizontal strip (None = whole picture)
SPRITES = [
    ("idle_0", "Tom Right View.jpeg", "idle", 0),
    ("idle_1", "Tom Right View.jpeg", "idle", 1),
    ("idle_2", "Tom Right View.jpeg", "idle", 2),
    ("idle_3", "Tom Right View.jpeg", "idle", 3),
    ("sit", "Tom Ori.jpeg", "sit", None),
    ("walk_0", "Walk 1.jpeg", "walk", None),
    ("walk_1", "Walk 2.jpeg", "walk", None),
    ("walk_2", "Walk 3.jpeg", "walk", None),
    ("walk_3", "Walk 4.jpeg", "walk", None),
    ("sleep", "Sleep.jpeg", "sleep", None),
    ("petted", "Petted.jpeg", "petted", None),
    ("groom", "Groom.jpeg", "groom", None),
    ("dragged", "Dragged.jpeg", "dragged", None),
    ("pounce_0", "Pounce 1.jpeg", "pounce_0", None),
    ("pounce_1", "Pounce 2.jpeg", "pounce_1", None),
    ("pounce_2", "Pounce 3.jpeg", "pounce_2", None),
    ("startle", "Startled.jpeg", "startle", None),  # optional (derived from pounce_0 when missing)
    ("eat", "Eat.jpeg", "eat", None),
    ("stretch", "Stretch.jpeg", "stretch", None),
    ("yawn", "Yawn.jpeg", "yawn", None),
    ("look_l", "LookLeft.jpeg", "look", None),
    ("look_r", "LookRight.jpeg", "look", None),
    ("look_u", "LookUp.jpeg", "look", None),
    ("look_d", "LookDown.jpeg", "look", None),
]

# per-sprite size correction: the AI drew these on a finer pixel grid, so the cat came out too big;
# sampling a coarser grid scales it down to the same body size as the walking cat
SCALE = {"eat": 0.78}

# groups whose frames must share one ground line (median of their bottoms)
SHARED_BASELINE = {"idle", "walk", "look"}


# --------------------------------------------------------------------------- grid detection
def edge_profile(a, axis):
    """How many strong colour edges lie on each column (axis=1) or row (axis=0)."""
    d = np.abs(np.diff(a.astype(np.int16), axis=axis)).sum(axis=2)
    d = np.where(d > 45, d, 0)
    return d.sum(axis=1 - axis).astype(float)  # index i = edge between px i and i+1


def autocorr_lag(p, lo=8, hi=70):
    p = p - p.mean()
    n = len(p)
    f = np.fft.rfft(p, 2 * n)
    ac = np.fft.irfft(f * np.conj(f))[:n]
    ac /= ac[0] + 1e-9
    rng = ac[lo:hi]
    m = rng.max()
    for i in range(1, len(rng) - 1):
        if rng[i] >= rng[i - 1] and rng[i] >= rng[i + 1] and rng[i] >= 0.6 * m:
            return lo + i
    return lo + int(rng.argmax())


def peak_positions(p, frac=0.22):
    idx = np.where(p > frac * p.max())[0]
    groups, start, prev = [], idx[0], idx[0]
    for i in idx[1:]:
        if i - prev > 2:
            groups.append((start, prev))
            start = i
        prev = i
    groups.append((start, prev))
    pos = []
    for s, e in groups:
        w = p[s : e + 1]
        pos.append((np.arange(s, e + 1) * w).sum() / w.sum() + 1)
    return np.array(pos)


def fit_grid(p):
    """Return (block size, offset) so that edges sit at offset + k*block."""
    b = float(autocorr_lag(p))
    pos = peak_positions(p)
    o = pos[0]
    for _ in range(3):  # refine, dropping off-grid outliers
        k = [0]
        for i in range(1, len(pos)):
            k.append(k[-1] + max(1, round((pos[i] - pos[i - 1]) / b)))
        k = np.array(k)
        b, o = np.polyfit(k, pos, 1)
        keep = np.abs(pos - (o + k * b)) < 0.2 * b
        if keep.all() or keep.sum() < 8:
            break
        pos = pos[keep]
    return float(b), float(o)


# --------------------------------------------------------------------------- sampling / keying
def sample_cells(a, bx, ox, by, oy):
    H, W, _ = a.shape
    j0, j1 = int(np.ceil(-ox / bx)), int(np.floor((W - ox) / bx))
    i0, i1 = int(np.ceil(-oy / by)), int(np.floor((H - oy) / by))
    cx = ox + (np.arange(j0, j1) + 0.5) * bx
    cy = oy + (np.arange(i0, i1) + 0.5) * by
    r = max(1, int(min(bx, by) * 0.2))
    offs = np.arange(-r, r + 1)
    xs = np.clip(np.round(cx[:, None] + offs[None, :]).astype(int), 0, W - 1)
    ys = np.clip(np.round(cy[:, None] + offs[None, :]).astype(int), 0, H - 1)
    patch = a[ys[:, :, None, None], xs[None, None, :, :]]  # ny, k, nx, k, 3
    ny, k, nx, _, _ = patch.shape
    patch = patch.transpose(0, 2, 1, 3, 4).reshape(ny, nx, k * k, 3)
    cells = np.median(patch, axis=2).astype(np.uint8)
    return cells, j0, i0


def is_key(c):
    r, g, b = (c[..., i].astype(int) for i in range(3))
    return (r > 150) & (b > 150) & (g < 0.5 * np.minimum(r, b))


def is_fringe(c):
    r, g, b = (c[..., i].astype(int) for i in range(3))
    return (r - g > 30) & (b - g > 30) & (b > 90)


def clean_mask(cells):
    key = is_key(cells)
    alpha = ~key
    # purple fringe next to the background
    pad = np.pad(key, 1, constant_values=True)
    near_bg = pad[:-2, 1:-1] | pad[2:, 1:-1] | pad[1:-1, :-2] | pad[1:-1, 2:]
    alpha &= ~(near_bg & is_fringe(cells))
    # drop tiny islands
    h, w = alpha.shape
    seen = np.zeros_like(alpha)
    for y in range(h):
        for x in range(w):
            if alpha[y, x] and not seen[y, x]:
                comp, q = [], deque([(y, x)])
                seen[y, x] = True
                while q:
                    cy, cx = q.popleft()
                    comp.append((cy, cx))
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny, nx = cy + dy, cx + dx
                        if 0 <= ny < h and 0 <= nx < w and alpha[ny, nx] and not seen[ny, nx]:
                            seen[ny, nx] = True
                            q.append((ny, nx))
                if len(comp) < 6:
                    for cy, cx in comp:
                        alpha[cy, cx] = False
    return alpha



# --------------------------------------------------------------------------- derived sprite: startled cat
def _shift(M, dy, dx):
    """M shifted so that out[y, x] == M[y - dy, x - dx] (False/0 outside)."""
    out = np.zeros_like(M)
    H, W = M.shape[:2]
    ys, yd = (slice(0, H - dy), slice(dy, H)) if dy >= 0 else (slice(-dy, H), slice(0, H + dy))
    xs, xd = (slice(0, W - dx), slice(dx, W)) if dx >= 0 else (slice(-dx, W), slice(0, W + dx))
    out[yd, xd] = M[ys, xs]
    return out


def _boundary(A):
    return A & ~(_shift(A, 1, 0) & _shift(A, -1, 0) & _shift(A, 0, 1) & _shift(A, 0, -1))


def make_startle(base, seed_salt=0):
    """Puffed-up, wide-eyed version of the crouching pose, derived from the artist's own pixels:
    outline -> fur, bushy tail, spiky fur tufts, fresh outline, big round eye."""
    OUT = np.array((70, 35, 27))
    P = 6
    h, w = base["alpha"].shape
    R = np.zeros((h + 2 * P, w + 2 * P, 3), int)
    A = np.zeros((h + 2 * P, w + 2 * P), bool)
    R[P:P + h, P:P + w] = base["rgb"]
    A[P:P + h, P:P + w] = base["alpha"]
    H, W = A.shape
    bottom_row = P + h - 1
    yy, xx = np.mgrid[0:H, 0:W]

    # eye position (blue cells) before anything is repainted
    blue = A & (R[..., 2] > R[..., 0] + 30)
    ey, ex = (np.where(blue)[0].mean(), np.where(blue)[1].mean()) if blue.any() else (None, None)
    blue_col = tuple(R[blue].mean(axis=0).astype(int)) if blue.any() else (102, 178, 232)

    # 1. turn the dark outline back into fur so the silhouette can change
    outline = A & _boundary(A) & (np.abs(R - OUT).sum(axis=2) < 60)
    for _ in range(4):
        todo = outline.copy()
        if not todo.any():
            break
        acc = np.zeros_like(R, float); cnt = np.zeros(A.shape, int)
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ok = _shift(A & ~outline, dy, dx)
            acc += _shift(R, dy, dx) * ok[..., None]
            cnt += ok
        fill = todo & (cnt > 0)
        R[fill] = (acc[fill] / cnt[fill][:, None]).round().astype(int)
        outline &= ~fill

    def grow(select):
        """add the cells in `select` (transparent cells touching the cat from below/left/right)"""
        nonlocal A, R
        acc = np.zeros_like(R, float); cnt = np.zeros(A.shape, int)
        for dy, dx in ((-1, 0), (0, 1), (0, -1)):   # neighbour below / right / left of the new cell
            ok = _shift(A, dy, dx)
            acc += _shift(R, dy, dx) * ok[..., None]
            cnt += ok
        new = select & ~A & (cnt > 0) & (yy <= bottom_row)
        R[new] = (acc[new] / cnt[new][:, None]).round().astype(int)
        A = A | new
        return new

    # 2. bushy tail: the brown fur in the left part of the sprite gets two cells fatter
    tail = (A & (R[..., 0] > 130) & (R[..., 0] < 205) & (R[..., 1] > 70) & (R[..., 1] < 135)
            & (R[..., 2] > 40) & (R[..., 2] < 105) & (R[..., 0] - R[..., 2] > 70) & (xx < P + 0.45 * w))
    for _ in range(2):
        grown = grow(_shift(tail, 1, 0) | _shift(tail, -1, 0) | _shift(tail, 0, 1) | _shift(tail, 0, -1))
        tail |= grown

    # 3. fur standing on end: short tufts everywhere, longer ones on the back / tail
    hsh = ((xx * 73856093) ^ (yy * 19349663) ^ seed_salt) % 7
    n1 = grow(hsh < 3)
    hsh2 = ((xx * 83492791) ^ (yy * 2654435761 % 1000003) ^ seed_salt) % 5
    grow(n1.copy() | (hsh2 == 0) & (xx < P + 0.6 * w))
    # a third, rarer row of tips
    hsh3 = ((xx * 668265263) ^ (yy * 374761393) ^ seed_salt) % 6
    grow(hsh3 == 0)

    # 4. fresh outline on the new silhouette
    R[_boundary(A)] = OUT

    # 5. one big round eye: white with a blue iris and a slit pupil
    if ey is not None:
        cy, cx = int(round(ey)), int(round(ex))
        W_, B_, K_ = (250, 248, 240), blue_col, (25, 28, 45)
        eye = [[None, W_, W_, W_, None],
               [W_, B_, K_, B_, W_],
               [W_, B_, K_, B_, W_],
               [None, W_, W_, W_, None]]
        for r_, row in enumerate(eye):
            for c_, col in enumerate(row):
                if col is not None:
                    y, x = cy - 1 + r_, cx - 2 + c_
                    if 0 <= y < H and 0 <= x < W:
                        R[y, x] = col; A[y, x] = True

    ys, xs = np.where(A)
    y0, y1, x0, x1 = ys.min(), ys.max(), xs.min(), xs.max()
    rgb = np.clip(R[y0:y1 + 1, x0:x1 + 1], 0, 255).astype(np.uint8)
    al = A[y0:y1 + 1, x0:x1 + 1]
    pivot = (int(round(P + base["cx"] - x0)), int(P + h - y0))   # feet line stays where it was
    return dict(name="startle", group="startle", rgb=rgb, alpha=al, b=base["b"],
                top_px=0, bottom_px=0, cx=base["cx"], pivot=pivot)


# --------------------------------------------------------------------------- main
def load(path, tile):
    im = Image.open(path).convert("RGB")
    if tile is not None:
        s = im.height
        im = im.crop((tile * s, 0, (tile + 1) * s, s))
    return np.asarray(im)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--colors", type=int, default=48, help="shared palette size (0 = keep original colours)")
    ap.add_argument("--preview", action="store_true", help="also write preview.png (sprites at 4x on grey)")
    args = ap.parse_args()

    OUT.mkdir(parents=True, exist_ok=True)
    results = []
    for name, fname, group, tile in SPRITES:
        if not (PHOTO / fname).exists():
            print(f"{name:9s} skipped ({fname} not found)")
            continue
        a = load(PHOTO / fname, tile)
        bx, ox = fit_grid(edge_profile(a, 1))
        by, oy = fit_grid(edge_profile(a, 0))
        b = (bx + by) / 2 / SCALE.get(name, 1.0)
        cells, j0, i0 = sample_cells(a, b, ox, b, oy)
        alpha = clean_mask(cells)
        ys, xs = np.where(alpha)
        if len(xs) == 0:
            raise SystemExit(f"{name}: nothing left after keying - check the background colour")
        x0, x1, y0, y1 = xs.min(), xs.max(), ys.min(), ys.max()
        rgb = cells[y0 : y1 + 1, x0 : x1 + 1]
        al = alpha[y0 : y1 + 1, x0 : x1 + 1]
        # geometry in source pixels (for baselines inside a group)
        top_px = oy + (i0 + y0) * b
        bottom_px = oy + (i0 + y1 + 1) * b
        cx = (xs.astype(float) - x0).mean() + 0.5
        results.append(dict(name=name, group=group, rgb=rgb, alpha=al, b=b, top_px=top_px,
                            bottom_px=bottom_px, cx=cx))
        print(f"{name:9s} grid {b:5.1f}px  -> {rgb.shape[1]}x{rgb.shape[0]} cells")

    # shared palette
    if args.colors > 0:
        px = np.concatenate([r["rgb"][r["alpha"]] for r in results])
        side = int(np.ceil(np.sqrt(len(px))))
        flat = np.zeros((side * side, 3), np.uint8)
        flat[: len(px)] = px
        pal = Image.fromarray(flat.reshape(side, side, 3)).quantize(
            colors=args.colors, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
        for r in results:
            q = np.asarray(Image.fromarray(r["rgb"]).quantize(palette=pal, dither=Image.Dither.NONE).convert("RGB"))
            # small accent colours (blue eyes, pink tongue) would be merged away -> keep them,
            # only snapped to a coarse 16-step grid so they stay consistent between sprites
            c = r["rgb"].astype(int)
            accent = ((c[..., 2] > c[..., 0] + 30) | ((c[..., 0] > 200) & (c[..., 0] - c[..., 1] > 70) & (c[..., 2] > 110) & (c[..., 2] - c[..., 1] > 15))) & r["alpha"]
            q = q.copy()
            q[accent] = (np.round(c[accent] / 16) * 16).clip(0, 255).astype(np.uint8)
            r["rgb"] = q

    # startled pose: use the real picture if it exists, otherwise derive it from the crouching pose
    if not any(r["name"] == "startle" for r in results):
        src = next((r for r in results if r["name"] == "pounce_0"), None)
        if src is not None:
            results.append(make_startle(src))
            print("startle   derived from pounce_0 ->", results[-1]["alpha"].shape[::-1], "cells")

    # baselines
    base = {}
    for g in SHARED_BASELINE:
        base[g] = float(np.median([r["bottom_px"] for r in results if r["group"] == g]))

    manifest = {}
    for r in results:
        h, w = r["alpha"].shape
        rgba = np.dstack([r["rgb"], (r["alpha"] * 255).astype(np.uint8)])
        Image.fromarray(rgba, "RGBA").save(OUT / f"{r['name']}.png")
        if "pivot" in r:
            py = r["pivot"][1]
        elif r["group"] == "dragged":
            py = round(h * 0.12)  # held by the scruff near the top
        else:
            ground = base.get(r["group"], r["bottom_px"])
            py = round((ground - r["top_px"]) / r["b"])
        px = r["pivot"][0] if "pivot" in r else round(r["cx"])
        manifest[r["name"]] = dict(file=f"{r['name']}.png", w=w, h=h, pivotX=px, pivotY=int(py))
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"\nwrote {len(manifest)} sprites + manifest.json -> {OUT}")

    if args.preview:
        scale = 4
        cw = max(r["alpha"].shape[1] for r in results) * scale + 16
        chh = max(r["alpha"].shape[0] for r in results) * scale + 16
        cols = 4
        rows = (len(results) + cols - 1) // cols
        sheet = Image.new("RGB", (cols * cw, rows * chh), (70, 70, 80))
        for n, r in enumerate(results):
            im = Image.open(OUT / f"{r['name']}.png")
            im = im.resize((im.width * scale, im.height * scale), Image.NEAREST)
            sheet.paste(im, ((n % cols) * cw + 8, (n // cols) * chh + 8), im)
        sheet.save(OUT.parent / "preview.png")
        print("preview ->", OUT.parent / "preview.png")


if __name__ == "__main__":
    main()
