'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('dshDownloads', {
  list: () => ipcRenderer.invoke('dsh-downloads:list'),
  pause: (id) => ipcRenderer.invoke('dsh-downloads:pause', id),
  resume: (id) => ipcRenderer.invoke('dsh-downloads:resume', id),
  cancel: (id) => ipcRenderer.invoke('dsh-downloads:cancel', id),
  reveal: (id) => ipcRenderer.invoke('dsh-downloads:reveal', id),
  remove: (id) => ipcRenderer.invoke('dsh-downloads:remove', id),
  clearDone: () => ipcRenderer.invoke('dsh-downloads:clear-done'),
  close: () => ipcRenderer.send('dsh-downloads:close'),
  onUpdate: (listener) => {
    const handler = (_event, tasks) => listener(tasks);
    ipcRenderer.on('dsh-downloads:update', handler);
    return () => ipcRenderer.removeListener('dsh-downloads:update', handler);
  },
});
