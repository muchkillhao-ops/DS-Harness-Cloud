'use strict';

// 设置窗口的最小桥：只暴露读取、保存、动作三个调用，不把整个 ipcRenderer 交给页面。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dshCloudSettings', {
  get: () => ipcRenderer.invoke('dsh-cloud-settings:get'),
  set: (patch) => ipcRenderer.invoke('dsh-cloud-settings:set', patch),
  action: (name) => ipcRenderer.invoke('dsh-cloud-settings:action', name),
  close: () => ipcRenderer.send('dsh-cloud-settings:close'),
  onUpdate: (listener) => {
    const handler = (_event, update) => listener(update);
    ipcRenderer.on('dsh-cloud-settings:update-state', handler);
    return () => ipcRenderer.removeListener('dsh-cloud-settings:update-state', handler);
  },
});
