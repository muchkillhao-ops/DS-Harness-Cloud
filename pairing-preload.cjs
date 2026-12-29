'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dshPairing', {
  info: () => ipcRenderer.invoke('dsh-pair:info'),
  submit: (code, name, origin, loginUrl) => ipcRenderer.invoke('dsh-pair:submit', { code, name, origin, loginUrl }),
  cancel: () => ipcRenderer.invoke('dsh-pair:cancel'),
});
