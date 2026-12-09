const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('smr', {
  call: (cmd, extra = {}) => ipcRenderer.invoke('cmd', { cmd, ...extra }),
  onEvent: (fn) => ipcRenderer.on('evt', (_e, msg) => fn(msg)),
});
