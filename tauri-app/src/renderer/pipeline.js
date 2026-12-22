'use strict';
/* Photo -> sprite, the in-app version of tools/process_sprites.py.
 * Pure functions on {w, h, data: RGBA}, so it runs both in the webview and in Node.
 */
(() => {
  // key, label, file-name patterns, baseline group, tile inside a 4-frame strip
  const SLOTS = [
    { key: 'sit', label: 'Duduk (wajib)', match: ['ori', 'sit', 'duduk'], sprites: ['sit'] },
    { key: 'idle', label: 'Strip diam, 4 frame', match: ['rightview', 'idle', 'strip'], sprites: ['idle_0', 'idle_1', 'idle_2', 'idle_3'], strip: true },
    { key: 'walk1', label: 'Jalan 1', match: ['walk1'], sprites: ['walk_0'] },
    { key: 'walk2', label: 'Jalan 2', match: ['walk2'], sprites: ['walk_1'] },
    { key: 'walk3', label: 'Jalan 3', match: ['walk3'], sprites: ['walk_2'] },
    { key: 'walk4', label: 'Jalan 4', match: ['walk4'], sprites: ['walk_3'] },
    { key: 'sleep', label: 'Tidur', match: ['sleep'], sprites: ['sleep'] },
    { key: 'petted', label: 'Dielus', match: ['petted'], sprites: ['petted'] },
    { key: 'groom', label: 'Grooming', match: ['groom'], sprites: ['groom'] },
    { key: 'dragged', label: 'Diangkat', match: ['dragged'], sprites: ['dragged'] },
    { key: 'pounce1', label: 'Terkam 1 (merunduk)', match: ['pounce1'], sprites: ['pounce_0'] },
    { key: 'pounce2', label: 'Terkam 2 (melompat)', match: ['pounce2'], sprites: ['pounce_1'] },
    { key: 'pounce3', label: 'Terkam 3 (mendarat)', match: ['pounce3'], sprites: ['pounce_2'] },
    { key: 'startled', label: 'Kaget', match: ['startled', 'startle'], sprites: ['startle'] },
    { key: 'eat', label: 'Makan', match: ['eat'], sprites: ['eat'] },
    { key: 'stretch', label: 'Meregang', match: ['stretch'], sprites: ['stretch'] },
    { key: 'yawn', label: 'Menguap', match: ['yawn'], sprites: ['yawn'] },
    { key: 'lookleft', label: 'Lirik kiri', match: ['lookleft'], sprites: ['look_l'] },
    { key: 'lookright', label: 'Lirik kanan', match: ['lookright'], sprites: ['look_r'] },
    { key: 'lookup', label: 'Lirik atas', match: ['lookup'], sprites: ['look_u'] },
    { key: 'lookdown', label: 'Lirik bawah', match: ['lookdown'], sprites: ['look_d'] },
  ];
  const MAXW = 82, MAXH = 56; // must match the cat window in cat.js

  // "Walk 1.jpeg" -> walk1, "Tom Ori.png" -> sit. Longer patterns win.
  function slotForFile(name) {
    const n = name.toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9]/g, '');
    let best = null, len = 0;
    for (const s of SLOTS) {
      for (const m of s.match) {
        if ((n === m || n.endsWith(m)) && m.length > len) { best = s.key; len = m.length; }
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- grid detection
  function edgeProfile(img, horizontal) {
    const { w, h, data } = img;
    const p = new Float64Array(horizontal ? w - 1 : h - 1);
    const step = horizontal ? 4 : w * 4;
    for (let y = 0; y < (horizontal ? h : h - 1); y++) {
      for (let x = 0; x < (horizontal ? w - 1 : w); x++) {
        const i = (y * w + x) * 4, j = i + step;
        const d = Math.abs(data[i] - data[j]) + Math.abs(data[i + 1] - data[j + 1]) + Math.abs(data[i + 2] - data[j + 2]);
        if (d > 45) p[horizontal ? x : y] += d;
      }
    }
    return p;
  }

  function autocorrLag(p, lo = 8, hi = 70) {
    const n = p.length;
    const mean = p.reduce((a, b) => a + b, 0) / n;
    const c = Array.from(p, (v) => v - mean);
    const ac = [];
    for (let k = 0; k < hi; k++) {
      let s = 0;
      for (let i = 0; i + k < n; i++) s += c[i] * c[i + k];
      ac.push(s);
    }
    const rng = ac.slice(lo).map((v) => v / (ac[0] + 1e-9));
    const m = Math.max(...rng);
    for (let i = 1; i < rng.length - 1; i++) {
      if (rng[i] >= rng[i - 1] && rng[i] >= rng[i + 1] && rng[i] >= 0.6 * m) return lo + i;
    }
    return lo + rng.indexOf(m);
  }

  function peakPositions(p, frac = 0.22) {
    let max = 0;
    for (const v of p) if (v > max) max = v;
    const idx = [];
    for (let i = 0; i < p.length; i++) if (p[i] > frac * max) idx.push(i);
    if (!idx.length) return [];
    const groups = [];
    let start = idx[0], prev = idx[0];
    for (const i of idx.slice(1)) {
      if (i - prev > 2) { groups.push([start, prev]); start = i; }
      prev = i;
    }
    groups.push([start, prev]);
    return groups.map(([s, e]) => {
      let sum = 0, tot = 0;
      for (let i = s; i <= e; i++) { sum += i * p[i]; tot += p[i]; }
      return sum / tot + 1;
    });
  }

  function fitLine(xs, ys) {
    const n = xs.length;
    const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
    let num = 0, den = 0;
    for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
    const b = num / den;
    return [b, my - b * mx];
  }

  function fitGrid(p) {
    let b = autocorrLag(p);
    let pos = peakPositions(p);
    if (pos.length < 2) return [b, pos[0] || 0];
    let o = pos[0];
    for (let it = 0; it < 3; it++) {
      const k = [0];
      for (let i = 1; i < pos.length; i++) k.push(k[i - 1] + Math.max(1, Math.round((pos[i] - pos[i - 1]) / b)));
      [b, o] = fitLine(k, pos);
      const keep = pos.map((v, i) => Math.abs(v - (o + k[i] * b)) < 0.2 * b);
      const count = keep.filter(Boolean).length;
      if (count === pos.length || count < 8) break;
      pos = pos.filter((_, i) => keep[i]);
    }
    return [b, o];
  }

  // ---------------------------------------------------------------- sampling / keying
  function sampleCells(img, b, ox, oy) {
    const { w: W, h: H, data } = img;
    const j0 = Math.ceil(-ox / b), j1 = Math.floor((W - ox) / b);
    const i0 = Math.ceil(-oy / b), i1 = Math.floor((H - oy) / b);
    const w = j1 - j0, h = i1 - i0;
    const rgb = new Uint8Array(w * h * 3);
    const r = Math.max(1, Math.floor(b * 0.2));
    const buf = [[], [], []];
    for (let i = 0; i < h; i++) {
      for (let j = 0; j < w; j++) {
        const cx = ox + (j0 + j + 0.5) * b, cy = oy + (i0 + i + 0.5) * b;
        for (const list of buf) list.length = 0;
        for (let dy = -r; dy <= r; dy++) {
          const y = Math.min(H - 1, Math.max(0, Math.round(cy + dy)));
          for (let dx = -r; dx <= r; dx++) {
            const x = Math.min(W - 1, Math.max(0, Math.round(cx + dx)));
            const k = (y * W + x) * 4;
            buf[0].push(data[k]); buf[1].push(data[k + 1]); buf[2].push(data[k + 2]);
          }
        }
        for (let ch = 0; ch < 3; ch++) {
          buf[ch].sort((a, c) => a - c);
          rgb[(i * w + j) * 3 + ch] = buf[ch][buf[ch].length >> 1];
        }
      }
    }
    return { rgb, w, h, j0, i0 };
  }

  const isKey = (r, g, b) => r > 150 && b > 150 && g < 0.5 * Math.min(r, b);
  const isFringe = (r, g, b) => r - g > 30 && b - g > 30 && b > 90;

  function cleanMask({ rgb, w, h }) {
    const key = new Uint8Array(w * h), alpha = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) key[i] = isKey(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]) ? 1 : 0;
    const bg = (x, y) => x < 0 || y < 0 || x >= w || y >= h || key[y * w + x];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (key[i]) continue;
        const nearBg = bg(x - 1, y) || bg(x + 1, y) || bg(x, y - 1) || bg(x, y + 1);
        alpha[i] = nearBg && isFringe(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]) ? 0 : 1;
      }
    }
    // drop tiny islands
    const seen = new Uint8Array(w * h);
    for (let s = 0; s < w * h; s++) {
      if (!alpha[s] || seen[s]) continue;
      const comp = [s];
      seen[s] = 1;
      for (let q = 0; q < comp.length; q++) {
        const i = comp[q], x = i % w, y = (i - x) / w;
        for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const n = ny * w + nx;
          if (alpha[n] && !seen[n]) { seen[n] = 1; comp.push(n); }
        }
      }
      if (comp.length < 6) for (const i of comp) alpha[i] = 0;
    }
    return alpha;
  }

  // one photo (or one tile) at block size b * shrink -> trimmed cells plus their place in the photo
  function extract(img, grid, shrink) {
    const b = grid.b * shrink;
    const cells = sampleCells(img, b, grid.ox, grid.oy);
    const alpha = cleanMask(cells);
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, area = 0, sumX = 0;
    for (let y = 0; y < cells.h; y++) {
      for (let x = 0; x < cells.w; x++) {
        if (!alpha[y * cells.w + x]) continue;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
        area++; sumX += x;
      }
    }
    if (!area) return null;
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    const rgb = new Uint8Array(w * h * 3), al = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const s = (y0 + y) * cells.w + x0 + x, d = y * w + x;
        al[d] = alpha[s];
        rgb.set(cells.rgb.subarray(s * 3, s * 3 + 3), d * 3);
      }
    }
    return {
      w, h, rgb, alpha: al, area, b,
      topPx: grid.oy + (cells.i0 + y0) * b,
      bottomPx: grid.oy + (cells.i0 + y1 + 1) * b,
      cx: sumX / area - x0 + 0.5,
    };
  }

  // ---------------------------------------------------------------- shared palette
  const isAccent = (r, g, b) => b > r + 30 || (r > 200 && r - g > 70 && b > 110 && b - g > 15);

  function medianCut(pixels, count) {
    const boxes = [pixels];
    const widest = (box) => {
      let best = 0, range = -1;
      for (let c = 0; c < 3; c++) {
        let lo = 255, hi = 0;
        for (const p of box) { if (p[c] < lo) lo = p[c]; if (p[c] > hi) hi = p[c]; }
        if (hi - lo > range) { range = hi - lo; best = c; }
      }
      return [best, range];
    };
    while (boxes.length < count) {
      let pick = -1, score = 0, channel = 0;
      boxes.forEach((box, i) => {
        if (box.length < 2) return;
        const [c, range] = widest(box);
        const s = range * Math.sqrt(box.length);
        if (s > score) { score = s; pick = i; channel = c; }
      });
      if (pick < 0) break;
      const box = boxes[pick].sort((a, b) => a[channel] - b[channel]);
      boxes.splice(pick, 1, box.slice(0, box.length >> 1), box.slice(box.length >> 1));
    }
    return boxes.filter((b) => b.length).map((box) => [0, 1, 2].map((c) => Math.round(box.reduce((a, p) => a + p[c], 0) / box.length)));
  }

  function applyPalette(results, colors) {
    const pixels = [];
    for (const r of results) {
      for (let i = 0; i < r.alpha.length; i++) if (r.alpha[i]) pixels.push([r.rgb[i * 3], r.rgb[i * 3 + 1], r.rgb[i * 3 + 2]]);
    }
    const pal = medianCut(pixels, colors);
    for (const r of results) {
      for (let i = 0; i < r.alpha.length; i++) {
        const [R, G, B] = r.rgb.subarray(i * 3, i * 3 + 3);
        if (r.alpha[i] && isAccent(R, G, B)) { // blue eyes / pink tongue would be merged away
          r.rgb.set([R, G, B].map((v) => Math.min(255, Math.round(v / 16) * 16)), i * 3);
          continue;
        }
        let best = pal[0], dist = Infinity;
        for (const p of pal) {
          const d = (p[0] - R) ** 2 + (p[1] - G) ** 2 + (p[2] - B) ** 2;
          if (d < dist) { dist = d; best = p; }
        }
        r.rgb.set(best, i * 3);
      }
    }
  }

  // ---------------------------------------------------------------- whole set
  function crop(img, x0, width) {
    const data = new Uint8ClampedArray(width * img.h * 4);
    for (let y = 0; y < img.h; y++) data.set(img.data.subarray((y * img.w + x0) * 4, (y * img.w + x0 + width) * 4), y * width * 4);
    return { w: width, h: img.h, data };
  }

  const median = (list) => {
    const s = [...list].sort((a, b) => a - b), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const GROUP = (name) => name.replace(/_[0-9lrud]$/, '').replace(/^pounce$/, name);
  const SHARED = new Set(['idle', 'walk', 'look']);

  /**
   * photos: { slotKey: {w,h,data} }
   * opts.refAreas: { spriteName: opaque cells } of the built-in cat; used to bring a new cat to the same size
   * opts.sizes: { slotKey: percent } manual correction on top of that
   * returns { sprites: { name: {w,h,pivotX,pivotY,rgba} }, warnings: [] }
   */
  function processSet(photos, opts = {}) {
    const { refAreas = null, sizes = {}, colors = 40 } = opts;
    const results = [], warnings = [];
    for (const slot of SLOTS) {
      const photo = photos[slot.key];
      if (!photo) continue;
      const corner = photo.data;
      if (!isKey(corner[0], corner[1], corner[2])) throw new Error(`${slot.label}: latar harus magenta polos (#FF00FF).`);
      if (slot.strip && photo.w < photo.h * 3) throw new Error(`${slot.label}: harus berupa 4 frame berjajar (lebar 4x tinggi).`);
      slot.sprites.forEach((name, tile) => {
        const img = slot.strip ? crop(photo, tile * Math.floor(photo.w / 4), Math.floor(photo.w / 4)) : photo;
        const [bx, ox] = fitGrid(edgeProfile(img, true));
        const [by, oy] = fitGrid(edgeProfile(img, false));
        const grid = { b: (bx + by) / 2, ox, oy };
        let r = extract(img, grid, 1);
        if (!r) throw new Error(`${slot.label}: tidak ada kucing setelah latar dibuang.`);
        // The AI draws on grids of different fineness. Compare with the same pose of the built-in cat
        // and resample when the size is clearly off; also never exceed the cat window.
        let shrink = 1;
        const ref = refAreas && refAreas[name];
        if (ref) {
          const ratio = Math.sqrt(r.area / ref);
          if (ratio > 1.12 || ratio < 0.88) shrink = ratio;
        }
        shrink /= (sizes[slot.key] || 100) / 100;
        shrink = Math.max(shrink, (r.w / MAXW) * 1.001, (r.h / MAXH) * 1.001);
        if (Math.abs(shrink - 1) > 0.01) r = extract(img, grid, shrink) || r;
        for (let i = 0; i < 4 && (r.w > MAXW || r.h > MAXH); i++) {
          shrink *= Math.max(r.w / MAXW, r.h / MAXH) * 1.01;
          r = extract(img, grid, shrink);
        }
        results.push({ name, ...r });
      });
    }
    if (!results.some((r) => r.name === 'sit')) throw new Error('Foto duduk wajib ada.');
    applyPalette(results, colors);

    const ground = {};
    for (const g of SHARED) {
      const list = results.filter((r) => GROUP(r.name) === g);
      if (list.length) ground[g] = median(list.map((r) => r.bottomPx));
    }
    const sprites = {};
    for (const r of results) {
      let pivotY;
      if (r.name === 'dragged') pivotY = Math.round(r.h * 0.12);
      else {
        let line = ground[GROUP(r.name)] ?? r.bottomPx;
        if (Math.abs(line - r.bottomPx) > 3 * r.b) line = r.bottomPx; // drawn at another height: stand on its own feet
        pivotY = Math.round((line - r.topPx) / r.b);
      }
      const rgba = new Uint8ClampedArray(r.w * r.h * 4);
      for (let i = 0; i < r.alpha.length; i++) {
        rgba.set(r.rgb.subarray(i * 3, i * 3 + 3), i * 4);
        rgba[i * 4 + 3] = r.alpha[i] ? 255 : 0;
      }
      sprites[r.name] = { w: r.w, h: r.h, pivotX: Math.round(r.cx), pivotY, rgba };
    }
    if (!sprites.walk_0) warnings.push('Tanpa foto jalan, kucing akan meluncur dalam pose duduk.');
    return { sprites, warnings };
  }

  const api = { SLOTS, slotForFile, processSet };
  if (typeof module !== 'undefined') module.exports = api;
  else window.CatPipeline = api;
})();
