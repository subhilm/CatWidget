// Copies the sprites from ../app into src/assets (the sprite pipeline writes to ../app).
// src/renderer/* (cat.js v2, bridge.js, index.html) is Tauri-only and never overwritten.
const fs = require('fs');
const path = require('path');

const from = path.join(__dirname, '..', 'app');
const to = path.join(__dirname, 'src');

fs.rmSync(path.join(to, 'assets'), { recursive: true, force: true });
fs.cpSync(path.join(from, 'assets', 'sprites'), path.join(to, 'assets', 'sprites'), { recursive: true });
console.log('synced sprites from ../app');
