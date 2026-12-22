'use strict';
/* Desktop cat v2 (Tauri).
 *
 * The webview is a SMALL transparent window that follows the cat. All logic runs in global
 * physical pixels of the virtual desktop; 1 sprite "cell" = C device pixels (integer => crisp).
 * Rust feeds us: tick (cursor + left button, ~60 Hz) and world (monitors, taskbar, windows, ~10 Hz).
 */

const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');

// ----------------------------------------------------------------------------- config
const MAXW = 82, MAXH = 56;            // biggest sprite, in cells
const PAD_X = 14, PAD_TOP = 26, PAD_BOT = 4; // room for particles around it
let C = 3;                             // device px per cell
let soundOn = true, ballOn = false, laserOn = false;

const winW = () => (MAXW + 2 * PAD_X) * C;
const winH = () => (MAXH + PAD_TOP + PAD_BOT) * C;
const anchorX = () => winW() / 2;
const anchorY = () => winH() - PAD_BOT * C;

const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sign = (v) => (v < 0 ? -1 : 1);
const now = () => performance.now();

// ----------------------------------------------------------------------------- sprites
const sprites = {};
// a custom cat may come with only some poses: fill the gaps with its own closest one (never the built-in cat)
const FALLBACK = [['sit', 'idle_0'], ['idle_0', 'sit'], ['idle_1', 'idle_0'], ['idle_2', 'idle_0'], ['idle_3', 'idle_0'],
  ['walk_0', 'sit'], ['walk_1', 'walk_0'], ['walk_2', 'walk_0'], ['walk_3', 'walk_1'], ['sleep', 'sit'], ['petted', 'sit'],
  ['groom', 'sit'], ['dragged', 'sit'], ['pounce_0', 'walk_0'], ['pounce_1', 'pounce_0'], ['pounce_2', 'pounce_0']];

async function loadSprites() {
  const custom = await window.catApi.getCustomCat().catch(() => null);
  const manifest = custom ? custom.sprites : await (await fetch('../assets/sprites/manifest.json')).json();
  await Promise.all(Object.entries(manifest).map(async ([name, m]) => {
    const img = new Image();
    img.src = custom ? m.png : '../assets/sprites/' + m.file;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = m.w; c.height = m.h;
    const cx = c.getContext('2d');
    cx.drawImage(img, 0, 0);
    const data = cx.getImageData(0, 0, m.w, m.h).data;
    const mask = new Uint8Array(m.w * m.h);
    for (let i = 0; i < mask.length; i++) mask[i] = data[i * 4 + 3] > 20 ? 1 : 0;
    // px/py = the point that sits on cat.x / cat.y. The dragged cat is anchored at its feet too
    // (the window only reserves room below the feet for a few cells), the scruff is just where the cursor holds it.
    sprites[name] = { ...m, img, mask, px: m.pivotX, py: name === 'dragged' ? m.h : m.pivotY };
  }));
  for (const [name, from] of FALLBACK) {
    if (!sprites[name] && sprites[from]) sprites[name] = name === 'dragged' ? { ...sprites[from], py: sprites[from].h } : sprites[from];
  }
}

const ANIMS = {
  idle:  { frames: ['idle_0', 'idle_1', 'idle_2', 'idle_3'], dur: [900, 700, 140, 800] }, // idle_2 = blink
  walk:  { frames: ['walk_0', 'walk_1', 'walk_2', 'walk_3'], dur: [150, 150, 150, 150] },
  run:   { frames: ['walk_0', 'walk_1', 'walk_2', 'walk_3'], dur: [80, 80, 80, 80] },
  groom: { frames: ['groom', 'idle_0'], dur: [420, 260] },
};
function seq(anim, t) {
  const total = anim.dur.reduce((a, b) => a + b, 0);
  let m = t % total;
  for (let i = 0; i < anim.frames.length; i++) {
    if (m < anim.dur[i]) return sprites[anim.frames[i]];
    m -= anim.dur[i];
  }
  return sprites[anim.frames[0]];
}

// ----------------------------------------------------------------------------- world
let world = { mons: [], taskbar: null, wins: [], fullscreen: false };
let platforms = []; // {id, kind:'floor'|'win', x1, x2, y, winId?}
let desk = { minX: 0, maxX: 1920, maxY: 1080 };

function subtract(segs, [a, b]) {
  const out = [];
  for (const [s, e] of segs) {
    if (b <= s || a >= e) { out.push([s, e]); continue; }
    if (a > s) out.push([s, a]);
    if (b < e) out.push([b, e]);
  }
  return out;
}

function buildPlatforms() {
  const P = [];
  const mons = world.mons;
  if (!mons.length) { platforms = P; return; }
  desk = {
    minX: Math.min(...mons.map((m) => m.x)),
    maxX: Math.max(...mons.map((m) => m.x + m.w)),
    maxY: Math.max(...mons.map((m) => m.y + m.h)),
  };

  // floors: bottom of each monitor's work area, or the top of the taskbar while it is showing.
  // One platform per monitor (stable id); walking across touching floors of equal height is handled by floorExtent().
  for (const m of mons) {
    let y = m.wy + m.wh;
    const tb = world.taskbar;
    if (tb && tb.visible && tb.cx >= m.x && tb.cx < m.x + m.w) y = Math.min(y, tb.top);
    P.push({ id: 'floor:' + m.x, kind: 'floor', x1: m.x, x2: m.x + m.w, y });
  }

  // window tops, minus whatever is covered by windows above them
  const wins = world.wins;
  wins.forEach((w, i) => {
    if (!w.plat) return;
    const mon = mons.find((m) => w.x + w.w / 2 >= m.x && w.x + w.w / 2 < m.x + m.w);
    if (!mon) return;
    if (w.y - mon.y < (MAXH + 8) * C) return;           // no room for the cat above it
    if (w.y > mon.wy + mon.wh - 30 * C) return;          // practically on the floor
    let segs = [[Math.max(w.x, mon.x), Math.min(w.x + w.w, mon.x + mon.w)]];
    for (let j = 0; j < i; j++) {
      const o = wins[j];
      if (o.y <= w.y && w.y < o.y + o.h) segs = subtract(segs, [o.x, o.x + o.w]);
    }
    for (const [a, b] of segs) {
      if (b - a >= 70 * C) P.push({ id: 'win:' + w.id, kind: 'win', x1: a, x2: b, y: w.y, winId: w.id });
    }
  });
  platforms = P;
}

// ----------------------------------------------------------------------------- stats / mood
const stats = { hunger: 25, happy: 60, energy: 85, ts: Date.now(), lastFed: 0, lastMorning: 0 };
let lastInteract = now();
let lastSave = 0, lastInfo = 0;

function loadStats(saved) {
  if (saved && typeof saved === 'object') {
    Object.assign(stats, saved);
    const hours = clamp((Date.now() - (saved.ts || Date.now())) / 3.6e6, 0, 10);
    stats.hunger = clamp(stats.hunger + hours * 12, 0, 100);
    stats.happy = clamp(stats.happy - hours * 4, 15, 100);
    stats.energy = clamp(stats.energy + hours * 20, 0, 100);
  }
  stats.ts = Date.now();
}
function tickStats(dt) {
  const asleep = cat.state === 'sleep' || cat.state === 'settle';
  stats.hunger = clamp(stats.hunger + dt / 100, 0, 100);             // +1 per 100 s
  stats.energy = clamp(stats.energy + (asleep ? dt * 4 / 60 : -dt * 0.6 / 60), 0, 100);
  if (now() - lastInteract > 240000) stats.happy = clamp(stats.happy - dt / 240, 15, 100);
  stats.ts = Date.now();
  const t = now();
  if (t - lastSave > 20000) { lastSave = t; window.catApi.saveStats({ ...stats }); }
  if (t - lastInfo > 4000) {
    lastInfo = t;
    window.catApi.updateInfo(Math.round(stats.hunger), Math.round(stats.happy), Math.round(stats.energy));
  }
}
const isNight = () => { const h = new Date().getHours(); return h >= 23 || h < 5; };
const isMorning = () => { const h = new Date().getHours(); return h >= 6 && h < 10; };

// ----------------------------------------------------------------------------- sound (8-bit, synthesised)
let actx = null;
function audio() {
  if (!soundOn) return null;
  if (!actx) { try { actx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return null; } }
  if (actx.state === 'suspended') actx.resume().catch(() => {});
  return actx;
}
function tone(f0, f1, dur, type = 'square', vol = 0.05, delay = 0, vibrato = 0) {
  const a = audio();
  if (!a) return;
  const t0 = a.currentTime + delay;
  const o = a.createOscillator();
  const g = a.createGain();
  o.type = type;
  o.frequency.setValueAtTime(f0, t0);
  o.frequency.linearRampToValueAtTime(f1, t0 + dur);
  if (vibrato) {
    const lfo = a.createOscillator(); const lg = a.createGain();
    lfo.frequency.value = 18; lg.gain.value = vibrato;
    lfo.connect(lg); lg.connect(o.frequency); lfo.start(t0); lfo.stop(t0 + dur);
  }
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(vol, t0 + 0.03);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g); g.connect(a.destination);
  o.start(t0); o.stop(t0 + dur + 0.02);
}
const sfx = {
  meow() { tone(520, 900, 0.14, 'square', 0.05, 0, 14); tone(900, 480, 0.26, 'square', 0.05, 0.14, 14); },
  chirp() { tone(900, 1500, 0.08, 'square', 0.04); tone(1500, 1100, 0.1, 'square', 0.04, 0.09); },
  purr() { for (let i = 0; i < 9; i++) tone(70, 62, 0.05, 'sawtooth', 0.045, i * 0.075); },
  bite() { for (let i = 0; i < 3; i++) tone(300 + i * 40, 120, 0.05, 'square', 0.035, i * 0.16); },
  startle() { tone(700, 1800, 0.1, 'square', 0.05); tone(1800, 600, 0.22, 'square', 0.04, 0.1, 25); },
};

// ----------------------------------------------------------------------------- the cat
const cat = {
  x: 0, y: 0, vx: 0, vy: 0, dir: 1,
  state: 'fall', t: 0, animT: 0,
  jitter: 0, bob: 0,
  idleFor: 3, actions: 0, target: 0, dive: false,
  support: null,             // {id, kind, winId, winX} while standing on something
  pending: null,             // planned hop {qid, tx}
  chaseRollAt: 0, chaseCooldownUntil: 0, begCooldownUntil: 0, stretchedAt: 0,
  nextHeart: 0, nextZ: 0, nextPurr: 0, bubbleUntil: 0,
};
const cursor = { x: -1e5, y: -1e5, down: false };
let mouseSpeed = 0, mvx = 0, mvy = 0;
let lastTick = { x: -1e5, y: -1e5, t: now() };
let press = { active: false, dragging: false, x: 0, y: 0 };
let prevDown = false, lastClickAt = 0, hoverT = 0;
let food = null; // {x,y,vy,landed,age,eating}
let ball = null; // {x,y,vx,vy,rot}
const dbg = { cursor: null, freezeWorld: false };

function setState(s) { cat.state = s; cat.t = 0; cat.animT = 0; cat.jitter = 0; cat.bob = 0; }
const GROUNDED = new Set(['idle', 'walk', 'groom', 'sleep', 'settle', 'wake', 'alert', 'chase', 'crouch', 'land',
  'petted', 'stretch', 'beg', 'bat', 'eat', 'toFood', 'toBall', 'startle']);
const grounded = () => GROUNDED.has(cat.state);

function spriteFor() {
  switch (cat.state) {
    case 'idle': return lookSprite() || seq(ANIMS.idle, cat.animT);
    case 'beg': return seq(ANIMS.idle, cat.animT);
    case 'walk': case 'toFood': case 'toBall': return seq(ANIMS.walk, cat.animT);
    case 'chase': return seq(ANIMS.run, cat.animT);
    case 'groom': return seq(ANIMS.groom, cat.animT);
    case 'sleep': return sprites.sleep;
    case 'settle': return cat.t < 0.75 && sprites.yawn ? sprites.yawn : sprites.sit;
    case 'wake': return sprites.sit;
    case 'alert': return sprites.idle_0;
    case 'stretch': return sprites.stretch || sprites.pounce_0;
    case 'eat': return sprites.eat || sprites.pounce_0;
    case 'crouch': return sprites.pounce_0;
    case 'bat': case 'land': return sprites.pounce_2;
    case 'startle': return sprites.startle || sprites.pounce_0;
    case 'leap': case 'fall': case 'hop': return sprites.pounce_1;
    case 'petted': return sprites.petted;
    case 'dragged': return sprites.dragged;
    default: return sprites.idle_0;
  }
}

// eyes follow the cursor while she sits: the picture is picked from where the cursor is relative to her head,
// and only after it has pointed the same way for a moment so the eyes do not flicker
const LOOK_RANGE = 700;   // device px: farther than this she just sits and breathes
function lookWanted() {
  if (cat.state !== 'idle' || cat.t < 0.4) return null;
  const hx = cat.x + cat.dir * 6 * C, hy = cat.y - 38 * C;
  const dx = (cursor.x - hx) * cat.dir, dy = cursor.y - hy;
  const dist = Math.hypot(dx, dy);
  if (dist > LOOK_RANGE || dist < 14 * C) return null;
  if (Math.abs(dy) > Math.abs(dx) * 1.3) return dy < 0 ? 'look_u' : 'look_d';
  return dx >= 0 ? 'look_r' : 'look_l';
}
function lookSprite() {
  const want = lookWanted(), now = performance.now();
  if (want !== cat.lookWant) { cat.lookWant = want; cat.lookSince = now; }
  if (now - cat.lookSince > 140) cat.lookShown = want;
  return cat.lookShown ? sprites[cat.lookShown] : null;
}

// ---- platforms / support
function floorAt(x, tol) {
  return platforms.find((p) => p.kind === 'floor' && x >= p.x1 && x < p.x2)
    || platforms.find((p) => p.kind === 'floor' && x >= p.x1 - tol && x <= p.x2 + tol) || null;
}
function curSeg() {
  if (!cat.support) return null;
  if (cat.support.kind === 'floor') return floorAt(cat.x, 3 * C);
  return platforms.find((p) => p.id === cat.support.id && cat.x >= p.x1 - 3 * C && cat.x <= p.x2 + 3 * C) || null;
}
// the stretch of floor she may walk along: touching monitors whose floors are at the same height are one floor
function floorExtent(seg) {
  let x1 = seg.x1, x2 = seg.x2, moved = true;
  while (moved) {
    moved = false;
    for (const p of platforms) {
      if (p.kind !== 'floor' || Math.abs(p.y - seg.y) > 2) continue;
      if (Math.abs(p.x2 - x1) <= 2 && p.x1 < x1) { x1 = p.x1; moved = true; }
      if (Math.abs(p.x1 - x2) <= 2 && p.x2 > x2) { x2 = p.x2; moved = true; }
    }
  }
  return [x1, x2];
}
function bounds() {
  const seg = curSeg();
  if (!seg) return [cat.x - 1, cat.x + 1];
  const m = (seg.kind === 'floor' ? 40 : 30) * C;
  const [a, b] = seg.kind === 'floor' ? floorExtent(seg) : [seg.x1, seg.x2];
  let lo = a + m, hi = b - m;
  if (hi < lo) lo = hi = (a + b) / 2;
  return [lo, hi];
}
function winX(id) { const w = world.wins.find((w) => w.id === id); return w ? w.x : 0; }
function landOn(p) {
  cat.support = { id: p.id, kind: p.kind, winId: p.winId, winX: p.kind === 'win' ? winX(p.winId) : 0 };
  cat.y = p.y; cat.vx = cat.vy = 0; cat.dive = false;
  setState('land');
}
function startFall(vx = 0) { cat.support = null; cat.vx = vx; cat.vy = 0; setState('fall'); }

const gravity = () => (8 * 22 * C) / (0.42 * 0.42);   // pounce: ~22 cells high in 0.42 s
const gravityHop = () => 600 * C;

function airborne(dt, g) {
  const py = cat.y;
  cat.vy += g * dt;
  cat.x += cat.vx * dt;
  cat.y += cat.vy * dt;
  if (cat.vy > 0) {
    let best = null;
    for (const p of platforms) {
      if (cat.x >= p.x1 && cat.x <= p.x2 && p.y >= py - 1 && p.y <= cat.y + 1 && (!best || p.y < best.y)) best = p;
    }
    if (best) { landOn(best); return true; }
  }
  if (cat.y > desk.maxY + 600 * C / 3) { // fell out of the world: put her back on a floor
    const f = platforms.find((p) => p.kind === 'floor');
    if (f) { cat.x = clamp(cat.x, f.x1 + 50 * C, f.x2 - 50 * C); cat.y = f.y - 200 * C; cat.vy = 0; }
  }
  return false;
}

function startHopTo(tx, ty) { // ballistic arc to (tx, ty)
  const g = gravityHop();
  const dy = ty - cat.y;
  const rise = Math.max(0, -dy) + 10 * C;
  const vy0 = -Math.sqrt(2 * g * rise);
  const tUp = -vy0 / g;
  const tDown = Math.sqrt(2 * Math.max(1, rise + dy) / g);
  const T = tUp + tDown;
  cat.vx = (tx - cat.x) / T;
  cat.vy = vy0;
  cat.support = null;
  cat.dir = Math.abs(tx - cat.x) > 2 ? sign(tx - cat.x) : cat.dir;
  setState('hop');
}

// ---- state entry helpers
function enterIdle() {
  setState('idle');
  cat.idleFor = rand(2.5, 6) * (stats.happy < 25 ? 1.8 : 1);
}
function startWalk() {
  const [lo, hi] = bounds();
  const seg = curSeg();
  let dx = rand(150, 850) * (Math.random() < 0.5 ? -1 : 1);
  let tgt = clamp(cat.x + dx, lo, hi);
  if (Math.abs(tgt - cat.x) < 100) tgt = clamp(cat.x - dx, lo, hi);
  cat.dive = false;
  if (seg && seg.kind === 'win' && Math.random() < 0.18) { // hop off the edge on purpose
    cat.dive = true;
    tgt = Math.random() < 0.5 ? seg.x1 - 30 * C : seg.x2 + 30 * C;
  }
  cat.target = tgt;
  cat.dir = sign(tgt - cat.x);
  setState('walk');
}
function startGroom() { setState('groom'); cat.idleFor = rand(2.4, 4); }
function startSleep() { setState('settle'); cat.nextZ = 0; }
function startAlert() { cat.dir = sign(cursor.x - cat.x); setState('alert'); spawnBang(); sfx.chirp(); }
function startCrouch() { cat.dir = sign(cursor.x - cat.x); setState('crouch'); }
function startStretch() { setState('stretch'); cat.stretchedAt = Date.now(); }
function startBeg() {
  cat.begCooldownUntil = now() + 28000;
  cat.dir = Math.abs(cursor.x - cat.x) < 900 * C / 3 ? sign(cursor.x - cat.x) : cat.dir;
  setState('beg');
  cat.bubbleUntil = now() + 2600;
  sfx.meow();
}
function startLeap() {
  const T = 0.42, g = gravity();
  cat.vx = clamp(cursor.x - cat.x, -60 * C, 60 * C) / T;
  cat.vy = -g * T / 2;
  cat.support = null;
  setState('leap');
}
function startStartle(newY) {
  cat.pending = { startleY: newY };
  spawnBang(); sfx.startle();
  setState('startle');
}
function planHop() {
  const seg = curSeg();
  if (!seg) return false;
  let best = null, bs = 1e9;
  for (const q of platforms) {
    if (q.id === seg.id || q.x2 - q.x1 < 70 * C) continue;
    const rise = seg.y - q.y;
    if (rise < 6 * C || rise > 85 * C) continue;
    const tx = clamp(cat.x, q.x1 + 30 * C, q.x2 - 30 * C);
    const dx = Math.abs(tx - cat.x);
    if (dx > 180 * C) continue;
    if (dx + rise < bs) { bs = dx + rise; best = { q, tx }; }
  }
  if (!best) return false;
  cat.pending = { qid: best.q.id, tx: best.tx };
  const gap = Math.abs(best.tx - cat.x);
  if (gap <= 35 * C) { cat.dir = sign(best.tx - cat.x); hopNow(); return true; }
  cat.target = best.tx - sign(best.tx - cat.x) * 30 * C;
  cat.dir = sign(cat.target - cat.x);
  cat.dive = false;
  setState('walk');
  return true;
}
function hopNow() {
  const p = cat.pending; cat.pending = null;
  const q = p && platforms.find((q) => q.id === p.qid && p.tx >= q.x1 && p.tx <= q.x2);
  if (q) startHopTo(p.tx, q.y); else enterIdle();
}

function decideNext() {
  cat.actions++;
  const t = now();
  const sleepy = 0.2 + (100 - stats.energy) / 160 + (isNight() ? 0.25 : 0);
  if (stats.energy < 25 || (cat.actions >= 4 && Math.random() < sleepy)) return startSleep();
  if (stats.hunger >= 70 && t > cat.begCooldownUntil && Math.random() < 0.5) return startBeg();
  if (ballOn && ball && Math.random() < 0.6) return startToBall();
  if (isMorning() && Date.now() - cat.stretchedAt > 3 * 3.6e6 && Math.random() < 0.6) return startStretch();
  const r = Math.random();
  if (r < 0.38) startWalk();
  else if (r < 0.5 && planHop()) { /* started */ }
  else if (r < 0.72) startGroom();
  else enterIdle();
}

// ---- feeding
function startFeed() {
  if (!grounded()) return;
  const dir = Math.random() < 0.5 ? -1 : 1;
  const [lo, hi] = bounds();
  food = { x: clamp(cat.x + dir * rand(25, 45) * C, lo, hi), y: cat.y - 70 * C, vy: 0, landed: false, age: 0, eat: 0 };
  lastInteract = now();
  if (cat.state === 'sleep' || cat.state === 'settle') setState('wake');
}
function startToFood() { cat.dir = sign(food.x - cat.x); setState('toFood'); }

// ---- ball
function ensureBall() {
  if (!ballOn) { ball = null; return; }
  if (!ball && cat.support) ball = { x: cat.x + cat.dir * 30 * C, y: cat.y - 40 * C, vx: 0, vy: 0, rot: 0, air: true };
}
function startToBall() { if (!ball) return enterIdle(); cat.dir = sign(ball.x - cat.x); setState('toBall'); }

// ---- interaction
function pivotOf(spr) { return { x: spr.px, y: spr.py }; }
function hitTest(gx, gy) {
  const spr = spriteFor();
  if (!spr) return false;
  const lx = Math.floor(((gx - cat.x) * cat.dir) / C + spr.px);
  const ly = Math.floor((gy - cat.y) / C + spr.py);
  if (lx < 0 || ly < 0 || lx >= spr.w || ly >= spr.h) return false;
  return spr.mask[ly * spr.w + lx] === 1;
}
function noteInteract() { lastInteract = now(); cat.actions = 0; }
function pet(viaHover) {
  noteInteract();
  stats.happy = clamp(stats.happy + (viaHover ? 3 : 7), 0, 100);
  if (cat.state !== 'petted') { cat.nextHeart = 0; cat.nextPurr = 0; setState('petted'); if (!viaHover) sfx.meow(); }
  else cat.t = 0;
}
function pickUp() { noteInteract(); cat.support = null; cat.vx = cat.vy = 0; setState('dragged'); sfx.chirp(); }
function drop() {
  startFall(clamp(mvx * 0.5, -1400, 1400));
  cat.vy = clamp(mvy * 0.5, -1400, 900);
}

function handleMouse(dt) {
  const down = cursor.down;
  const t = now();
  if (down && !prevDown) {
    if (cat.state !== 'dragged' && hitTest(cursor.x, cursor.y)) { press = { active: true, dragging: false, x: cursor.x, y: cursor.y }; audio(); }
  } else if (down && press.active && !press.dragging) {
    if (Math.hypot(cursor.x - press.x, cursor.y - press.y) > 8) { press.dragging = true; pickUp(); }
  } else if (!down && prevDown && press.active) {
    if (press.dragging) drop();
    else if (t - lastClickAt < 380) { lastClickAt = 0; startFeed(); }
    else { lastClickAt = t; pet(false); }
    press.active = false; press.dragging = false;
  }
  prevDown = down;

  // stroking with the cursor, no click needed
  const hover = !press.active && cat.state !== 'dragged' && hitTest(cursor.x, cursor.y);
  const stroke = hover && mouseSpeed > 40 && mouseSpeed < 1100;
  const calm = ['idle', 'groom', 'beg', 'sleep', 'settle', 'petted', 'wake'].includes(cat.state);
  if (stroke && calm) {
    hoverT += dt;
    if (cat.state === 'petted') cat.t = Math.min(cat.t, 1.4);
    else if (hoverT > 0.7 && cat.state !== 'sleep') { hoverT = 0; pet(true); }
  } else hoverT = Math.max(0, hoverT - dt * 2);
  return hover;
}

// ----------------------------------------------------------------------------- particles
const BITMAPS = {
  heart: { rows: ['.rr.rr.', 'rhrrrrr', 'rrrrrrr', '.rrrrr.', '..rrr..', '...r...'],
           pal: { r: '#ec5a76', h: '#ffb3c1' }, outline: '#5b1f33' },
  z:     { rows: ['ooooo', '...o.', '..o..', '.o...', 'ooooo'], pal: { o: '#d7e6ff' }, outline: '#27324f' },
  bang:  { rows: ['oo', 'oo', 'oo', 'oo', 'oo', '..', 'oo'], pal: { o: '#ffd84d' }, outline: '#5a3b00' },
  bubble: { rows: ['.wwwwwwwww.', 'wwwwwwwwwww', 'wwwbbbbwbww', 'wwbbbebbbbw', 'wwwbbbbwbww', 'wwwwwwwwwww', '.wwwwwwwww.', '..ww.......', '..w........'],
            pal: { w: '#fffdf2', b: '#4f9fe0', e: '#1d2a44' }, outline: '#2b2b3a' },
  fish:  { rows: ['..oooo..', '.oooooeo', 'oooooooo', '.oooooo.', '..oooo..'], pal: { o: '#e8944a', e: '#2b2b3a' }, outline: '#4a2a12' },
  ball:  { rows: ['..rrr..', '.rRrrr.', 'rrrRrrr', 'rrRrrrr', 'rrrrRrr', '.rrrRr.', '..rrr..'],
           pal: { r: '#d9534f', R: '#f6a09b' }, outline: '#4a1513' },
};
const particles = [];
function spawn(type, x, y, vx, vy, life) { particles.push({ type, x, y, vx, vy, life, max: life }); }
function headPos() {
  const spr = spriteFor();
  return { x: cat.x + cat.dir * spr.w * 0.18 * C, y: cat.y - (spr.py - 2) * C };
}
function spawnBang() { const h = headPos(); spawn('bang', h.x, h.y - 4 * C, 0, -5 * C, 0.8); }
function spawnHeart() { const h = headPos(); spawn('heart', h.x + rand(-6, 6) * C, h.y, rand(-3, 3) * C, -10.8 * C, 1.3); }
function spawnZ() { const h = headPos(); spawn('z', h.x, h.y, 0, -4.5 * C, 2.2); }

function drawBitmap(bm, gx, gy, s, ox, oy) {
  const x = Math.round(gx - ox), y = Math.round(gy - oy);
  const rows = bm.rows;
  ctx.fillStyle = bm.outline;
  for (let r = 0; r < rows.length; r++) for (let c = 0; c < rows[r].length; c++) {
    if (rows[r][c] === '.') continue;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) ctx.fillRect(x + (c + dx) * s, y + (r + dy) * s, s, s);
  }
  for (let r = 0; r < rows.length; r++) for (let c = 0; c < rows[r].length; c++) {
    const ch = rows[r][c];
    if (ch === '.') continue;
    ctx.fillStyle = bm.pal[ch];
    ctx.fillRect(x + c * s, y + r * s, s, s);
  }
}

// ----------------------------------------------------------------------------- world updates
function onWorld(w) {
  world = w;
  // ride the window we are standing on
  if (cat.support && cat.support.kind === 'win' && grounded()) {
    const win = world.wins.find((x) => x.id === cat.support.winId);
    if (win) { cat.x += win.x - cat.support.winX; cat.support.winX = win.x; cat.y = win.y; }
  }
  buildPlatforms();
}

function validateSupport() {
  if (!cat.support || !grounded()) return;
  if (cat.state === 'startle' && cat.pending && cat.pending.startleY !== undefined) return;
  const seg = curSeg();
  if (!seg) { startFall(cat.dir * 15 * C); return; }
  if (seg.kind === 'floor') {
    if (seg.id !== cat.support.id) {                       // walked onto the next monitor
      if (Math.abs(seg.y - cat.y) <= 8) { cat.support.id = seg.id; cat.y = seg.y; }
      else if (seg.y > cat.y + 8) startFall(cat.dir * 15 * C);
      else startHopTo(cat.x + cat.dir * 10 * C, seg.y);
      return;
    }
    if (seg.y < cat.y - 8) { startStartle(seg.y); return; } // taskbar slid up under us
    if (seg.y > cat.y + 8) { startFall(0); return; }        // taskbar left again
    cat.y = seg.y;
  }
}

// ----------------------------------------------------------------------------- update
function update(dt) {
  cat.t += dt;
  cat.animT += dt * 1000;
  const t = now();
  const hover = handleMouse(dt);
  window.catApi.setIgnore(!(hover || press.active || cat.state === 'dragged'));
  validateSupport();

  // the cursor wakes her curiosity
  const calm = ['idle', 'walk', 'groom'].includes(cat.state);
  const dyc = cursor.y - cat.y;
  const inBand = dyc > -130 * C && dyc < 25 * C;
  if (calm && inBand) {
    const dist = Math.hypot(cursor.x - cat.x, cursor.y - (cat.y - 25 * C));
    if (laserOn) {
      if (t > cat.chaseCooldownUntil && dist < 400 * C && dist > 18 * C) startAlert();
    } else if (t > cat.chaseRollAt && t > cat.chaseCooldownUntil && dist < 130 * C && dist > 18 * C && mouseSpeed > 380) {
      cat.chaseRollAt = t + 4500;
      const p = stats.hunger > 85 ? 0.15 : 0.35 + stats.happy / 200;
      if (Math.random() < p) startAlert();
    }
  }

  const [lo, hi] = bounds();
  switch (cat.state) {
    case 'idle':
      if (food && food.landed && !food.eat) { startToFood(); break; }
      if (cat.t > cat.idleFor) decideNext();
      break;

    case 'walk': {
      cat.x += cat.dir * 20 * C * dt;
      const done = (cat.dir > 0 && cat.x >= cat.target) || (cat.dir < 0 && cat.x <= cat.target);
      if (!cat.dive) cat.x = clamp(cat.x, lo, hi);
      if (done) {
        if (cat.pending && cat.pending.qid) hopNow(); else enterIdle();
      }
      break;
    }

    case 'groom':
      if (food && food.landed && !food.eat) { startToFood(); break; }
      if (cat.t > cat.idleFor) enterIdle();
      break;

    case 'settle':
      if (cat.t > 1.3) setState('sleep');
      break;

    case 'sleep': {
      if (t > cat.nextZ) { spawnZ(); cat.nextZ = t + 1700; }
      if (t > cat.nextPurr && stats.happy > 60) { sfx.purr(); cat.nextPurr = t + 5200; }
      const near = Math.hypot(cursor.x - cat.x, cursor.y - cat.y) < 30 * C;
      if (cat.t > 2 && (hover || (near && mouseSpeed > 500))) { setState('wake'); spawnBang(); }
      else if (stats.energy >= 96 && cat.t > 6) setState('wake');
      break;
    }

    case 'wake':
      if (cat.t > 0.7) {
        if (isMorning() && Date.now() - cat.stretchedAt > 3 * 3.6e6) startStretch(); else enterIdle();
      }
      break;

    case 'stretch':
      if (cat.t > 2.0) enterIdle();
      break;

    case 'beg':
      if (cat.t > 3) enterIdle();
      if (food && food.landed) startToFood();
      break;

    case 'alert':
      cat.dir = sign(cursor.x - cat.x);
      if (cat.t > 0.45) setState('chase');
      break;

    case 'chase': {
      const dx = cursor.x - cat.x;
      cat.dir = sign(dx);
      const canJump = cat.y - cursor.y < 70 * C && cursor.y < cat.y + 30 * C;
      if (canJump && Math.abs(dx) < 34 * C) { startCrouch(); break; }
      if (Math.abs(dx) < 4 * C || cat.t > 8) { cat.chaseCooldownUntil = t + 6000; enterIdle(); break; }
      cat.x = clamp(cat.x + cat.dir * 62 * C * dt, lo, hi);
      break;
    }

    case 'crouch':
      cat.jitter = Math.floor(cat.t / 0.07) % 2 === 0 ? 0 : 1; // butt-wiggle
      cat.dir = sign(cursor.x - cat.x) || cat.dir;
      if (cat.t > 0.55) startLeap();
      break;

    case 'leap':
      airborne(dt, gravity());
      break;

    case 'hop':
      airborne(dt, gravityHop());
      break;

    case 'fall':
      airborne(dt, gravity() * 1.2);
      break;

    case 'land':
      if (cat.t > 0.35) { cat.chaseCooldownUntil = t + (laserOn ? 1000 : 7000); enterIdle(); }
      break;

    case 'startle': { // frozen and puffed up for a moment, then up onto the taskbar
      cat.jitter = Math.floor(cat.t / 0.04) % 2 === 0 ? 0 : 1;
      if (cat.t > 0.45) {
        const y = cat.pending ? cat.pending.startleY : cat.y;
        cat.pending = null;
        startHopTo(cat.x + cat.dir * 8 * C, y);
      }
      break;
    }

    case 'petted':
      if (t > cat.nextHeart) { spawnHeart(); cat.nextHeart = t + 330; }
      if (t > cat.nextPurr) { sfx.purr(); cat.nextPurr = t + 1100; }
      if (cat.t > 2.4) enterIdle();
      break;

    case 'dragged': {
      cat.x = cursor.x;
      cat.y = cursor.y + (sprites.dragged.h - sprites.dragged.pivotY) * C;
      if (Math.abs(mvx) > 60) cat.dir = sign(mvx);
      break;
    }

    case 'toFood': {
      if (!food) { enterIdle(); break; }
      const dx = food.x - cat.x;
      cat.dir = sign(dx);
      if (Math.abs(dx) < 30 * C) { // the eating pose reaches ~39 cells ahead of her feet
        cat.snack = stats.hunger < 20;   // not really hungry: only a quick nibble, but she always takes a treat you give her
        food.eat = 1; setState('eat'); sfx.bite();
      } else cat.x = clamp(cat.x + cat.dir * 30 * C * dt, lo, hi);
      break;
    }

    case 'eat': {
      cat.bob = Math.floor(cat.t / 0.18) % 2;
      const dur = cat.snack ? 1.3 : 2.2;
      if (food) food.eat = clamp(cat.t / dur, 0, 1);
      if (Math.floor(cat.t / 0.45) !== Math.floor((cat.t - dt) / 0.45)) sfx.bite();
      if (cat.t > dur) {
        food = null;
        stats.hunger = clamp(stats.hunger - (cat.snack ? 12 : 55), 0, 100);
        stats.happy = clamp(stats.happy + (cat.snack ? 4 : 10), 0, 100);
        stats.lastFed = Date.now();
        noteInteract();
        for (let i = 0; i < 3; i++) setTimeout(spawnHeart, i * 250);
        sfx.purr();
        enterIdle();
      }
      break;
    }

    case 'toBall': {
      if (!ball) { enterIdle(); break; }
      const dx = ball.x - cat.x;
      cat.dir = sign(dx);
      if (Math.abs(dx) < 16 * C) {
        ball.vx = cat.dir * rand(45, 80) * C; ball.vy = -rand(8, 22) * C; ball.air = true;
        stats.happy = clamp(stats.happy + 1.5, 0, 100);
        setState('bat'); sfx.chirp();
      } else cat.x = clamp(cat.x + cat.dir * 48 * C * dt, lo, hi);
      break;
    }

    case 'bat':
      if (cat.t > 0.3) { enterIdle(); cat.idleFor = rand(0.6, 1.8); }
      break;

    default: break;
  }

  // keep her inside the desktop
  if (cat.state !== 'dragged') cat.x = clamp(cat.x, desk.minX + 20 * C, desk.maxX - 20 * C);

  updateFood(dt);
  updateBall(dt);

  // particles
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.life -= dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    if (p.type === 'z') p.vx = Math.sin((p.max - p.life) * 4) * 3 * C;
    if (p.life <= 0) particles.splice(i, 1);
  }
  tickStats(dt);
}

function updateFood(dt) {
  if (!food) return;
  food.age += dt;
  if (!food.landed) {
    food.vy += gravity() * 0.6 * dt;
    food.y += food.vy * dt;
    const yFloor = cat.support ? cat.y : food.y;
    if (cat.support && food.y >= yFloor) { food.y = yFloor; food.landed = true; sfx.bite(); }
  }
  if (food.landed && food.eat === -1 && food.age > 8) food = null;
  else if (food && food.landed && food.eat === 0 && food.age > 40) food = null;
}

function updateBall(dt) {
  if (!ballOn) { ball = null; return; }
  if (!ball) { ensureBall(); return; }
  if (!cat.support) return; // wait until she is standing somewhere
  const seg = curSeg();
  const floorY = seg ? seg.y : cat.y;
  ball.vy += gravity() * 0.5 * dt;
  ball.x += ball.vx * dt;
  ball.y += ball.vy * dt;
  ball.rot += ball.vx * dt;
  if (ball.y >= floorY) {
    ball.y = floorY;
    if (Math.abs(ball.vy) > 12 * C) ball.vy = -ball.vy * 0.45; else ball.vy = 0;
    ball.vx *= Math.pow(0.35, dt); // rolling friction
    if (Math.abs(ball.vx) < 2 * C) ball.vx = 0;
  }
  const lo = Math.max(cat.x - 44 * C, seg ? seg.x1 + 6 * C : -1e9);
  const hi = Math.min(cat.x + 44 * C, seg ? seg.x2 - 6 * C : 1e9);
  if (ball.x < lo) { ball.x = lo; ball.vx = Math.abs(ball.vx) * 0.5; }
  if (ball.x > hi) { ball.x = hi; ball.vx = -Math.abs(ball.vx) * 0.5; }
}

// ----------------------------------------------------------------------------- draw
let ox = 0, oy = 0;
function render() {
  const W = winW(), H = winH();
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; ctx.imageSmoothingEnabled = false; }
  ox = Math.round(cat.x - anchorX());
  oy = Math.round(cat.y - anchorY());
  window.catApi.moveWindow(ox, oy, W, H);

  ctx.clearRect(0, 0, W, H);
  const spr = spriteFor();
  if (!spr) return;

  if (food) {
    const s = Math.max(1, Math.round(C * 0.8));
    const shrink = food.eat > 0 ? 1 - food.eat * 0.8 : 1;
    ctx.save();
    ctx.translate(Math.round(food.x - ox), Math.round(food.y - oy));
    ctx.scale(shrink, shrink);
    drawBitmap(BITMAPS.fish, -4 * s, -5 * s, s, 0, 0);
    ctx.restore();
  }
  if (ball) {
    const s = Math.max(1, Math.round(C * 0.8));
    drawBitmap(BITMAPS.ball, ball.x - 3.5 * s, ball.y - 7 * s - 1, s, ox, oy);
  }

  const X = Math.round(cat.x - ox + cat.jitter * C);
  const Y = Math.round(cat.y - oy + cat.bob * C);
  ctx.save();
  ctx.translate(X, Y);
  ctx.scale(cat.dir, 1);
  const x0 = -spr.px * C, y0 = -spr.py * C;
  if (cat.state === 'sleep') { // breathing: the back rises one cell, the bottom 4 rows stay put
    const inhale = Math.floor(cat.animT / 1100) % 2 === 1;
    const top = spr.h - 4;
    ctx.drawImage(spr.img, 0, 0, spr.w, top, x0, y0 - (inhale ? C : 0), spr.w * C, top * C + (inhale ? C : 0));
    ctx.drawImage(spr.img, 0, top, spr.w, 4, x0, y0 + top * C, spr.w * C, 4 * C);
  } else {
    ctx.drawImage(spr.img, x0, y0, spr.w * C, spr.h * C);
  }
  ctx.restore();

  if (now() < cat.bubbleUntil) { // "feed me" thought bubble
    const h = headPos();
    const s = Math.max(1, Math.round(C * 0.8));
    drawBitmap(BITMAPS.bubble, h.x - 2 * s, h.y - 14 * s + (Math.floor(now() / 400) % 2) * s, s, ox, oy);
  }
  for (const p of particles) {
    const fade = p.life / p.max;
    if (fade < 0.3 && Math.floor(p.life * 20) % 2 === 0) continue;
    const s = Math.max(1, Math.round(C * (p.type === 'z' ? 0.7 : 0.8)));
    drawBitmap(BITMAPS[p.type], p.x, p.y, s, ox, oy);
  }
}

// ----------------------------------------------------------------------------- loop & events
let last = performance.now();
function frame(t) {
  const dt = Math.min(0.05, (t - last) / 1000);
  last = t;
  update(dt);
  render();
  requestAnimationFrame(frame);
}

window.catApi.onTick((p) => {
  const c = dbg.cursor || p;
  const t = now();
  const dtm = (t - lastTick.t) / 1000;
  if (dtm > 0.02) {
    const vx = (c.x - lastTick.x) / dtm, vy = (c.y - lastTick.y) / dtm;
    mvx = mvx * 0.6 + vx * 0.4; mvy = mvy * 0.6 + vy * 0.4;
    mouseSpeed = Math.hypot(mvx, mvy);
    lastTick = { x: c.x, y: c.y, t };
  }
  cursor.x = c.x; cursor.y = c.y; cursor.down = !!c.down;
});
window.catApi.onWorld((w) => { if (!dbg.freezeWorld) onWorld(w); });
window.catApi.onCommand((c) => {
  if (c.type === 'scale') { C = c.value; }
  else if (c.type === 'sleep') {
    if (cat.state === 'sleep' || cat.state === 'settle') setState('wake'); else if (grounded()) startSleep();
  } else if (c.type === 'come') {
    cat.chaseCooldownUntil = 0; noteInteract();
    if (grounded()) startAlert();
  } else if (c.type === 'feed') startFeed();
  else if (c.type === 'toggle') {
    if (c.key === 'sound') soundOn = c.value;
    if (c.key === 'ball') { ballOn = c.value; if (!ballOn) ball = null; }
    if (c.key === 'laser') laserOn = c.value;
  }
});

async function init() {
  const st = await window.catApi.getState();
  if (st) {
    if (st.scale) C = st.scale;
    soundOn = st.sound !== false; ballOn = !!st.ball; laserOn = !!st.laser;
    loadStats(st.stats);
  }
  await loadSprites();
  onWorld(await window.catApi.getWorld());
  const mon = world.mons.find((m) => m.primary) || world.mons[0] || { x: 0, y: 0, w: 1920, h: 1080 };
  cat.x = mon.x + mon.w * 0.65;
  cat.y = mon.y - 60 * C; // drops in from above the screen
  cat.dir = -1;
  cursor.x = cat.x; cursor.y = cat.y - 2000;
  startFall(0);
  requestAnimationFrame(frame);
}
// handles for tests / debugging
window.__cat = { cat, stats, onWorld, planHop, startStartle, startToBall, ensureBall, buildPlatforms, enterIdle, tickStats, sfx, audio, particles, cursor, dbg, get platforms() { return platforms; }, get world() { return world; },
  get ball() { return ball; }, get food() { return food; }, setState, startFeed, startSleep, startAlert, startStretch, startBeg,
  get C() { return C; }, set ballOn(v) { ballOn = v; }, set laserOn(v) { laserOn = v; } };
init().catch((err) => console.error('init failed', err));
