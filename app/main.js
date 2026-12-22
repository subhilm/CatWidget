'use strict';
const { app, BrowserWindow, Tray, Menu, screen, ipcMain, nativeImage, protocol, net } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

// app://cat/... serves files from this folder, so the page is same-origin with its sprites
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let win = null;
let tray = null;
let pollTimer = null;
let ignoring = true;
let hidden = false;
let settings = { scale: 3, floor: 0 };

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try { settings = { ...settings, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; } catch { /* first run */ }
}
function saveSettings() {
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings)); } catch { /* ignore */ }
}

if (!app.requestSingleInstanceLock()) app.quit();

function fitWindow() {
  if (!win) return;
  const wa = screen.getPrimaryDisplay().workArea; // excludes the taskbar -> cat walks on top of it
  win.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
}

function createWindow() {
  win = new BrowserWindow({
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false, // clicking the cat must not steal focus from the user's app
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  fitWindow();
  win.setIgnoreMouseEvents(true, { forward: true });
  win.loadURL('app://cat/renderer/index.html');
  win.once('ready-to-show', () => win.showInactive());
  if (process.env.CAT_DEBUG) win.webContents.openDevTools({ mode: 'detach' });
  if (process.env.CAT_SHOT) { // self-test: save a few frames of the window to PNG files, then quit
    win.webContents.on('console-message', (_e, level, msg) => console.log('[renderer]', msg));
    setTimeout(() => win.webContents.executeJavaScript(`(() => { const s = spriteFor(); const x = cat.x, y = cat.y - (s.pivotY / 2) * u();
      cat.state = 'idle'; cat.t = 0; cat.idleFor = 99; mouse.x = x; mouse.y = y;
      const o = { clientX: x, clientY: y, button: 0, pointerId: 1, bubbles: true };
      window.dispatchEvent(new PointerEvent('pointerdown', o)); window.dispatchEvent(new PointerEvent('pointerup', o)); return cat.state; })()`).then((r) => console.log('after click ->', r)), 4000);
    const shots = [2500, 5500, 9000];
    shots.forEach((ms, i) => setTimeout(async () => {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(`${process.env.CAT_SHOT}_${i}.png`, img.toPNG());
      if (i === shots.length - 1) app.quit();
    }, ms));
  }
}

function startCursorPoll() {
  pollTimer = setInterval(() => {
    if (!win || win.isDestroyed() || hidden) return;
    const p = screen.getCursorScreenPoint();
    const b = win.getBounds();
    win.webContents.send('cursor', { x: p.x - b.x, y: p.y - b.y });
  }, 16);
}

function send(cmd) {
  if (win && !win.isDestroyed()) win.webContents.send('command', cmd);
}

function buildMenu() {
  const sizes = [[2, 'Kecil'], [3, 'Sedang'], [4, 'Besar'], [5, 'Sangat besar']];
  const floors = [[0, 'Dasar layar'], [24, 'Naik 24 px'], [48, 'Di atas taskbar (auto-hide)']];
  return Menu.buildFromTemplate([
    { label: 'Panggil kucing ke kursor', click: () => send({ type: 'come' }) },
    { label: 'Tidurkan / bangunkan', click: () => send({ type: 'sleep' }) },
    { type: 'separator' },
    {
      label: 'Ukuran',
      submenu: sizes.map(([v, label]) => ({
        label, type: 'radio', checked: settings.scale === v,
        click: () => { settings.scale = v; saveSettings(); send({ type: 'scale', value: v }); },
      })),
    },
    {
      label: 'Posisi lantai',
      submenu: floors.map(([v, label]) => ({
        label, type: 'radio', checked: settings.floor === v,
        click: () => { settings.floor = v; saveSettings(); send({ type: 'floor', value: v }); },
      })),
    },
    {
      label: 'Sembunyikan kucing', type: 'checkbox', checked: hidden,
      click: (item) => {
        hidden = item.checked;
        if (hidden) win.hide(); else win.showInactive();
      },
    },
    {
      label: 'Mulai bersama Windows', type: 'checkbox',
      checked: app.getLoginItemSettings({ path: process.execPath, args: [app.getAppPath()] }).openAtLogin,
      click: (item) => app.setLoginItemSettings({
        openAtLogin: item.checked, path: process.execPath, args: [app.getAppPath()],
      }),
    },
    { type: 'separator' },
    { label: 'Keluar', click: () => app.quit() },
  ]);
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'tray.png');
  const icon = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip('Desktop Cat');
  const refresh = () => tray.setContextMenu(buildMenu());
  refresh();
  tray.on('click', () => { refresh(); tray.popUpContextMenu(); });
  tray.on('right-click', refresh);
}

ipcMain.on('set-ignore', (_e, value) => {
  if (!win || win.isDestroyed() || value === ignoring) return;
  ignoring = value;
  win.setIgnoreMouseEvents(value, { forward: true });
});
ipcMain.handle('get-settings', () => settings);

app.whenReady().then(() => {
  protocol.handle('app', (req) => {
    const u = new URL(req.url);
    const file = path.normalize(path.join(__dirname, decodeURIComponent(u.pathname)));
    if (!file.startsWith(__dirname)) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
  loadSettings();
  createWindow();
  createTray();
  startCursorPoll();
  screen.on('display-metrics-changed', fitWindow);
  screen.on('display-removed', fitWindow);
});

app.on('before-quit', () => { clearInterval(pollTimer); });
app.on('window-all-closed', () => app.quit());
