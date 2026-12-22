'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('catApi', {
  onCursor: (cb) => ipcRenderer.on('cursor', (_e, p) => cb(p)),
  onCommand: (cb) => ipcRenderer.on('command', (_e, c) => cb(c)),
  setIgnore: (v) => ipcRenderer.send('set-ignore', v),
  getSettings: () => ipcRenderer.invoke('get-settings'),
});
