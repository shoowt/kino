import electron = require('electron');

const { contextBridge, ipcRenderer } = electron;

contextBridge.exposeInMainWorld('kino', {
  call: (method: string, args: unknown[]) => ipcRenderer.invoke('call', method, args),
  on: (listener: (name: string, data: unknown) => void) => {
    ipcRenderer.on('push', (_event, name: string, data: unknown) => listener(name, data));
  },
});
