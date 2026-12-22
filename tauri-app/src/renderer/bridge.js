'use strict';
// Thin wrapper over Tauri's global API. cat.js only talks to window.catApi.
(() => {
  const { event, core } = window.__TAURI__;
  let ignoring = null;
  let last = '';
  window.catApi = {
    onTick: (cb) => { event.listen('tick', (e) => cb(e.payload)); },
    onWorld: (cb) => { event.listen('world', (e) => cb(e.payload)); },
    onCommand: (cb) => { event.listen('command', (e) => cb(e.payload)); },
    // cat.js calls this every frame; only cross into Rust when the value changes
    setIgnore: (v) => {
      if (v === ignoring) return;
      ignoring = v;
      core.invoke('set_ignore', { value: v });
    },
    moveWindow: (x, y, w, h) => {
      const key = `${x},${y},${w},${h}`;
      if (key === last) return;
      last = key;
      core.invoke('move_window', { x, y, w, h }).catch(() => { last = ''; });
    },
    getState: () => core.invoke('get_state'),
    getWorld: () => core.invoke('get_world'),
    getCustomCat: () => core.invoke('get_custom_cat'),
    saveCustomCat: (cat) => core.invoke('save_custom_cat', { cat }),
    resetCustomCat: () => core.invoke('reset_custom_cat'),
    saveStats: (stats) => core.invoke('save_stats', { stats }),
    updateInfo: (hunger, happy, energy) => core.invoke('update_info', { hunger, happy, energy }),
  };
})();
