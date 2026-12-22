'use strict';
/* Desktop cat - renderer.
 * One full-screen transparent canvas. The cat is a state machine; every distance is measured in
 * "cells" (1 pixel of the pixel-art sprite) so behaviour scales with the size setting. */

const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');

let dpr = window.devicePixelRatio || 1;
let W = window.innerWidth;
let H = window.innerHeight;
let scaleSetting = 3; // device pixels per sprite cell (tray menu) - always an integer => crisp pixels
let floorOffset = 0;  // DIP the cat's feet are raised above the bottom of the screen (tray menu)

const sprites = {};
const mouse = { x: -9999, y: -9999 };
let mouseSpeed = 0; // DIP/s, smoothed
let lastMouse = { x: -9999, y: -9999, t: performance.now() };

const press = { down: false, x: 0, y: 0, dragging: false };

// ----------------------------------------------------------------------------- helpers
const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sign = (v) => (v < 0 ? -1 : 1);
const nowMs = () => performance.now();

function resize() {
  dpr = window.devicePixelRatio || 1;
  W = window.innerWidth;
  H = window.innerHeight;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  ctx.imageSmoothingEnabled = false;
}
const cellDev = () => Math.max(1, Math.round(scaleSetting)); // device px per cell
const u = () => cellDev() / dpr; // DIP per cell, as actually drawn

// ----------------------------------------------------------------------------- sprites
async function loadSprites() {
  const manifest = await (await fetch('../assets/sprites/manifest.json')).json();
  await Promise.all(Object.entries(manifest).map(async ([name, m]) => {
    const img = new Image();
    img.src = '../assets/sprites/' + m.file;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = m.w; c.height = m.h;
    const cx = c.getContext('2d');
    cx.drawImage(img, 0, 0);
    const data = cx.getImageData(0, 0, m.w, m.h).data;
    const mask = new Uint8Array(m.w * m.h);
    for (let i = 0; i < mask.length; i++) mask[i] = data[i * 4 + 3] > 20 ? 1 : 0;
    sprites[name] = { ...m, img, mask };
  }));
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

// ----------------------------------------------------------------------------- the cat
const cat = {
  x: 0, y: 0,           // pivot point in DIP (feet on the ground; the scruff while dragged)
  vx: 0, vy: 0,
  dir: 1,               // 1 = facing right (sprites are drawn facing right)
  state: 'fall',
  t: 0,                 // seconds in the current state
  animT: 0,             // ms in the current state
  idleFor: 3,
  actions: 0,           // idle choices since the last interaction -> gets sleepy
  target: 0,
  jitter: 0,
  chaseRollAt: 0,
  chaseCooldownUntil: 0,
  nextHeart: 0,
  nextZ: 0,
};

function setState(s) {
  cat.state = s;
  cat.t = 0;
  cat.animT = 0;
  cat.jitter = 0;
}

function enterIdle() { setState('idle'); cat.idleFor = rand(2.5, 6); }

function spriteFor() {
  switch (cat.state) {
    case 'idle': return seq(ANIMS.idle, cat.animT);
    case 'walk': return seq(ANIMS.walk, cat.animT);
    case 'chase': return seq(ANIMS.run, cat.animT);
    case 'groom': return seq(ANIMS.groom, cat.animT);
    case 'sleep': return sprites.sleep;
    case 'settle':
    case 'wake': return sprites.sit;
    case 'alert': return sprites.idle_0;
    case 'crouch': return sprites.pounce_0;
    case 'leap':
    case 'fall': return sprites.pounce_1;
    case 'land': return sprites.pounce_2;
    case 'petted': return sprites.petted;
    case 'dragged': return sprites.dragged;
    default: return sprites.idle_0;
  }
}

// ---- state entry helpers
function startWalk() {
  const margin = 45 * u();
  let dx = rand(120, 700) * (Math.random() < 0.5 ? -1 : 1);
  cat.target = clamp(cat.x + dx, margin, W - margin);
  if (Math.abs(cat.target - cat.x) < 80) cat.target = clamp(cat.x - dx, margin, W - margin);
  cat.dir = sign(cat.target - cat.x);
  setState('walk');
}
function startGroom() { setState('groom'); cat.idleFor = rand(2.4, 4); }
function startSleep() { setState('settle'); cat.nextZ = 0; }
function startAlert() { cat.dir = sign(mouse.x - cat.x); setState('alert'); spawnBang(); }
function startChase() { setState('chase'); }
function startCrouch() { cat.dir = sign(mouse.x - cat.x); setState('crouch'); }

function startLeap() {
  const T = 0.42;
  const dx = clamp(mouse.x - cat.x, -60 * u(), 60 * u());
  const g = gravity();
  cat.vx = dx / T;
  cat.vy = -g * T / 2;
  setState('leap');
}
const gravity = () => (8 * 22 * u()) / (0.42 * 0.42); // peak jump ~ 22 cells

function decideNext() {
  cat.actions++;
  if (cat.actions >= 6 && Math.random() < 0.6) return startSleep();
  const r = Math.random();
  if (r < 0.5) startWalk();
  else if (r < 0.72) startGroom();
  else enterIdle();
}

// ---- interaction
function hitTest(px, py) {
  const spr = spriteFor();
  if (!spr) return false;
  const s = cellDev();
  const lx = Math.floor(((px - cat.x) * dpr * cat.dir) / s + spr.pivotX);
  const ly = Math.floor(((py - cat.y) * dpr) / s + spr.pivotY);
  if (lx < 0 || ly < 0 || lx >= spr.w || ly >= spr.h) return false;
  return spr.mask[ly * spr.w + lx] === 1;
}

function pet() {
  cat.actions = 0;
  if (cat.state !== 'petted') { cat.nextHeart = 0; setState('petted'); } else { cat.t = 0; }
}

function pickUp() {
  cat.actions = 0;
  setState('dragged');
  cat.vx = cat.vy = 0;
}
function drop() {
  const spr = sprites.dragged;
  cat.y = mouse.y + (spr.h - spr.pivotY) * u(); // pivot moves from scruff to feet
  cat.vy = 0; cat.vx = 0;
  setState('fall');
}

window.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  mouse.x = e.clientX; mouse.y = e.clientY;
  if (!hitTest(mouse.x, mouse.y)) return;
  press.down = true; press.dragging = false; press.x = mouse.x; press.y = mouse.y;
  canvas.setPointerCapture(e.pointerId);
});
window.addEventListener('pointermove', (e) => {
  mouse.x = e.clientX; mouse.y = e.clientY;
  if (press.down && !press.dragging && Math.hypot(mouse.x - press.x, mouse.y - press.y) > 6) {
    press.dragging = true;
    pickUp();
  }
});
window.addEventListener('pointerup', (e) => {
  if (!press.down) return;
  press.down = false;
  if (press.dragging) { press.dragging = false; drop(); } else pet();
  try { canvas.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
});

window.catApi.onCursor((p) => {
  mouse.x = p.x; mouse.y = p.y;
});
window.catApi.onCommand((c) => {
  if (c.type === 'scale') { scaleSetting = c.value; }
  else if (c.type === 'floor') { floorOffset = c.value; }
  else if (c.type === 'sleep') {
    if (cat.state === 'sleep' || cat.state === 'settle') { setState('wake'); } else startSleep();
  } else if (c.type === 'come') {
    cat.chaseCooldownUntil = 0; cat.actions = 0;
    if (!['dragged', 'fall', 'leap', 'crouch', 'land'].includes(cat.state)) startAlert();
  }
});

// ----------------------------------------------------------------------------- particles
const BITMAPS = {
  heart: { rows: ['.rr.rr.', 'rhrrrrr', 'rrrrrrr', '.rrrrr.', '..rrr..', '...r...'],
           pal: { r: '#ec5a76', h: '#ffb3c1' }, outline: '#5b1f33' },
  z:     { rows: ['ooooo', '...o.', '..o..', '.o...', 'ooooo'], pal: { o: '#d7e6ff' }, outline: '#27324f' },
  bang:  { rows: ['oo', 'oo', 'oo', 'oo', 'oo', '..', 'oo'], pal: { o: '#ffd84d' }, outline: '#5a3b00' },
};
const particles = [];
function spawn(type, x, y, vx, vy, life) { particles.push({ type, x, y, vx, vy, life, max: life }); }
function headPos() {
  const spr = spriteFor();
  return { x: cat.x + cat.dir * (spr.w * 0.18) * u(), y: cat.y - (spr.pivotY - 2) * u() };
}
function spawnBang() { const h = headPos(); spawn('bang', h.x, h.y - 4 * u(), 0, -10, 0.8); }
function spawnHeart() { const h = headPos(); spawn('heart', h.x + rand(-6, 6) * u(), h.y, rand(-8, 8), -28 * u() / 3, 1.3); }
function spawnZ() { const h = headPos(); spawn('z', h.x, h.y, 14, -18 * u() / 3, 2.2); }

function drawBitmap(bm, x, y, s) {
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

// ----------------------------------------------------------------------------- update
function update(dt) {
  cat.t += dt;
  cat.animT += dt * 1000;
  const uu = u();
  const floor = H - floorOffset;
  const margin = 45 * uu;
  const now = nowMs();

  // hover / click-through
  const hover = press.down || cat.state === 'dragged' || hitTest(mouse.x, mouse.y);
  window.catApi.setIgnore(!hover);

  // can she be bothered by the cursor?
  const calm = ['idle', 'walk', 'groom'].includes(cat.state);
  if (calm && now > cat.chaseRollAt && now > cat.chaseCooldownUntil) {
    const dist = Math.hypot(mouse.x - cat.x, mouse.y - (cat.y - 25 * uu));
    if (dist < 130 * uu && dist > 18 * uu && mouseSpeed > 320) {
      cat.chaseRollAt = now + 4500;
      if (Math.random() < 0.6) startAlert();
    }
  }

  switch (cat.state) {
    case 'idle':
      if (cat.t > cat.idleFor) decideNext();
      break;

    case 'walk': {
      const speed = 20 * uu;
      cat.x += cat.dir * speed * dt;
      if ((cat.dir > 0 && cat.x >= cat.target) || (cat.dir < 0 && cat.x <= cat.target)) enterIdle();
      break;
    }

    case 'groom':
      if (cat.t > cat.idleFor) enterIdle();
      break;

    case 'settle':
      if (cat.t > 1.0) setState('sleep');
      break;

    case 'sleep': {
      if (now > cat.nextZ) { spawnZ(); cat.nextZ = now + 1700; }
      const near = Math.hypot(mouse.x - cat.x, mouse.y - cat.y) < 30 * uu;
      if (cat.t > 2 && (hitTest(mouse.x, mouse.y) || (near && mouseSpeed > 500))) { setState('wake'); spawnBang(); }
      break;
    }

    case 'wake':
      if (cat.t > 0.7) enterIdle();
      break;

    case 'alert':
      cat.dir = sign(mouse.x - cat.x);
      if (cat.t > 0.45) startChase();
      break;

    case 'chase': {
      const dx = mouse.x - cat.x;
      cat.dir = sign(dx);
      const canJump = floor - mouse.y < 70 * uu; // cursor within reach of a pounce
      if (canJump && Math.abs(dx) < 34 * uu) { startCrouch(); break; }
      if (Math.abs(dx) < 4 * uu || cat.t > 8) { cat.chaseCooldownUntil = now + 6000; enterIdle(); break; }
      cat.x += cat.dir * 62 * uu * dt;
      break;
    }

    case 'crouch':
      cat.jitter = Math.floor(cat.t / 0.07) % 2 === 0 ? 0 : 1; // butt-wiggle
      cat.dir = sign(mouse.x - cat.x) || cat.dir;
      if (cat.t > 0.55) startLeap();
      break;

    case 'leap':
      cat.vy += gravity() * dt;
      cat.x += cat.vx * dt;
      cat.y += cat.vy * dt;
      if (cat.vy > 0 && cat.y >= floor) { cat.y = floor; cat.vx = cat.vy = 0; setState('land'); }
      break;

    case 'land':
      if (cat.t > 0.35) { cat.chaseCooldownUntil = now + 7000; cat.actions = 0; enterIdle(); }
      break;

    case 'fall':
      cat.vy += gravity() * 1.2 * dt;
      cat.y += cat.vy * dt;
      if (cat.y >= floor) { cat.y = floor; cat.vy = 0; setState('land'); }
      break;

    case 'petted':
      if (now > cat.nextHeart) { spawnHeart(); cat.nextHeart = now + 330; }
      if (cat.t > 2.4) enterIdle();
      break;

    case 'dragged': {
      const nx = mouse.x;
      if (Math.abs(nx - cat.x) > 1.5) cat.dir = sign(cat.x - nx) * -1; // face movement direction
      cat.x = nx;
      cat.y = mouse.y;
      break;
    }
    default: break;
  }

  // keep inside the screen
  if (cat.state !== 'dragged') cat.x = clamp(cat.x, margin, Math.max(margin, W - margin));

  // particles
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.life -= dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    if (p.type === 'z') p.vx = Math.sin((p.max - p.life) * 4) * 10;
    if (p.life <= 0) particles.splice(i, 1);
  }
}

// ----------------------------------------------------------------------------- draw
function draw() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const spr = spriteFor();
  if (!spr) return;
  const s = cellDev();
  const X = Math.round(cat.x * dpr + cat.jitter * s);
  const Y = Math.round(cat.y * dpr);

  ctx.save();
  ctx.translate(X, Y);
  ctx.scale(cat.dir, 1);
  const x0 = -spr.pivotX * s;
  const y0 = -spr.pivotY * s;
  if (cat.state === 'sleep') {
    // breathing: the top of the body rises one cell and the bottom 4 rows stay put
    const inhale = Math.floor(cat.animT / 1100) % 2 === 1;
    const bottom = 4;
    const top = spr.h - bottom;
    if (inhale) {
      ctx.drawImage(spr.img, 0, 0, spr.w, top, x0, y0 - s, spr.w * s, top * s + s);
    } else {
      ctx.drawImage(spr.img, 0, 0, spr.w, top, x0, y0, spr.w * s, top * s);
    }
    ctx.drawImage(spr.img, 0, top, spr.w, bottom, x0, y0 + top * s, spr.w * s, bottom * s);
  } else {
    ctx.drawImage(spr.img, x0, y0, spr.w * s, spr.h * s);
  }
  ctx.restore();

  for (const p of particles) {
    const fade = p.life / p.max;
    if (fade < 0.3 && Math.floor(p.life * 20) % 2 === 0) continue; // blink out
    const bm = BITMAPS[p.type];
    const ps = Math.max(1, Math.round(s * (p.type === 'z' ? 0.7 : 0.8)));
    drawBitmap(bm, Math.round(p.x * dpr), Math.round(p.y * dpr), ps);
  }
}

// ----------------------------------------------------------------------------- loop
let last = performance.now();
function frame(t) {
  const dt = Math.min(0.05, (t - last) / 1000);
  last = t;

  // smoothed cursor speed (DIP/s)
  const dtm = (t - lastMouse.t) / 1000;
  if (dtm > 0.03) {
    const sp = Math.hypot(mouse.x - lastMouse.x, mouse.y - lastMouse.y) / dtm;
    mouseSpeed = mouseSpeed * 0.6 + sp * 0.4;
    lastMouse = { x: mouse.x, y: mouse.y, t };
  }

  update(dt);
  draw();
  requestAnimationFrame(frame);
}

async function init() {
  resize();
  window.addEventListener('resize', resize);
  const settings = await window.catApi.getSettings();
  if (settings && settings.scale) scaleSetting = settings.scale;
  if (settings && typeof settings.floor === 'number') floorOffset = settings.floor;
  await loadSprites();
  cat.x = W * 0.65;
  cat.y = -60 * u(); // drops in from the top of the screen
  cat.dir = -1;
  setState('fall');
  requestAnimationFrame(frame);
}
init().catch((err) => console.error('init failed', err));
