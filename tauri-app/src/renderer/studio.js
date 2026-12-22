'use strict';
// The "Ganti kucing" window: pick photos -> pipeline.js -> preview -> hand the sprites to the cat.
const { SLOTS, slotForFile, processSet } = window.CatPipeline;
const $ = (id) => document.getElementById(id);
const photos = {};   // slot key -> File
const cards = {};    // slot key -> {view, size}
let result = null;

function status(text, error = false) {
  $('status').textContent = text;
  $('status').className = error ? 'error' : '';
}

function invalidate() {
  result = null;
  const have = Object.keys(photos).length;
  $('preview').disabled = !photos.sit;
  $('apply').disabled = true;
  status(!have ? 'Belum ada foto.' : photos.sit ? `${have} foto dipilih.` : `${have} foto dipilih. Foto duduk masih kosong.`);
}

function showPhoto(key) {
  const view = cards[key].view;
  view.textContent = photos[key] ? '' : 'klik untuk memilih';
  if (!photos[key]) return;
  const img = new Image();
  img.src = URL.createObjectURL(photos[key]);
  img.onload = () => URL.revokeObjectURL(img.src);
  view.append(img);
}

function setPhoto(key, file) {
  if (file) photos[key] = file; else delete photos[key];
  showPhoto(key);
  invalidate();
}

for (const slot of SLOTS) {
  const el = document.createElement('div');
  el.className = 'slot';
  el.innerHTML = '<b></b><div class="view">klik untuk memilih</div><input type="file" accept="image/png,image/jpeg,image/webp" hidden>'
    + '<div class="size">Ukuran <input type="number" min="50" max="160" step="5" value="100">%<a>hapus</a></div>';
  el.querySelector('b').textContent = slot.label;
  const file = el.querySelector('input[type=file]'), view = el.querySelector('.view'), size = el.querySelector('.size input');
  view.onclick = () => file.click();
  file.onchange = () => { if (file.files[0]) setPhoto(slot.key, file.files[0]); file.value = ''; };
  size.onchange = invalidate;
  el.querySelector('a').onclick = () => setPhoto(slot.key, null);
  cards[slot.key] = { view, size };
  $('slots').append(el);
}

$('pickMany').onclick = () => $('many').click();
$('many').onchange = () => {
  const unknown = [];
  for (const file of $('many').files) {
    const key = slotForFile(file.name);
    if (key) { photos[key] = file; showPhoto(key); } else unknown.push(file.name);
  }
  $('many').value = '';
  invalidate();
  if (unknown.length) status(`Nama tidak dikenali (pilih lewat kotaknya): ${unknown.join(', ')}`, true);
};

async function pixels(source) {
  const bitmap = await createImageBitmap(source);
  const scale = Math.min(1, 4096 / Math.max(bitmap.width, bitmap.height)); // huge photos only slow things down
  const c = document.createElement('canvas');
  c.width = Math.round(bitmap.width * scale);
  c.height = Math.round(bitmap.height * scale);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(bitmap, 0, 0, c.width, c.height);
  return { w: c.width, h: c.height, data: g.getImageData(0, 0, c.width, c.height).data };
}

// opaque cell count of every built-in sprite: a new cat is scaled to match
async function builtinAreas() {
  const manifest = await (await fetch('../assets/sprites/manifest.json')).json();
  const areas = {};
  for (const [name, m] of Object.entries(manifest)) {
    const { data } = await pixels(await (await fetch('../assets/sprites/' + m.file)).blob());
    let n = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 20) n++;
    areas[name] = n;
  }
  return areas;
}

function toCanvas(sprite) {
  const c = document.createElement('canvas');
  c.width = sprite.w;
  c.height = sprite.h;
  c.getContext('2d').putImageData(new ImageData(sprite.rgba, sprite.w, sprite.h), 0, 0);
  return c;
}

$('preview').onclick = async () => {
  $('preview').disabled = true;
  status('Memproses foto…');
  try {
    const input = {}, sizes = {};
    for (const [key, file] of Object.entries(photos)) {
      input[key] = await pixels(file);
      sizes[key] = Number(cards[key].size.value) || 100;
    }
    const refAreas = await builtinAreas();
    await new Promise((r) => setTimeout(r, 30)); // let the status text paint before the heavy part
    const out = processSet(input, { refAreas, sizes });
    result = { sprites: {} };
    for (const [name, s] of Object.entries(out.sprites)) {
      result.sprites[name] = { w: s.w, h: s.h, pivotX: s.pivotX, pivotY: s.pivotY, png: toCanvas(s).toDataURL('image/png') };
    }
    for (const slot of SLOTS) {
      if (!photos[slot.key]) continue;
      const view = cards[slot.key].view;
      view.textContent = '';
      const sprite = out.sprites[slot.sprites[0]];
      const c = toCanvas(sprite);
      const zoom = Math.min(2, 130 / sprite.w, 116 / sprite.h);
      c.style.width = sprite.w * zoom + 'px';
      c.style.height = sprite.h * zoom + 'px';
      view.append(c);
    }
    $('apply').disabled = false;
    status(out.warnings[0] || 'Pratinjau siap. Atur "Ukuran" kalau ada pose yang kebesaran/kekecilan.');
  } catch (e) {
    status(e.message || String(e), true);
  }
  $('preview').disabled = !photos.sit;
};

$('apply').onclick = async () => {
  try {
    await window.catApi.saveCustomCat(result);
    status('Kucing sudah diganti.');
  } catch (e) {
    status(String(e), true);
  }
};

$('reset').onclick = async () => {
  try {
    await window.catApi.resetCustomCat();
    status('Kembali ke kucing bawaan.');
  } catch (e) {
    status(String(e), true);
  }
};
