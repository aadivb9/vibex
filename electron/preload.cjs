const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('relay', {
  chooseFolder: () => ipcRenderer.invoke('workspace:choose-folder'),
  bootstrapWorkspace: () => ipcRenderer.invoke('workspace:bootstrap'),
  saveWorkspace: (snapshot) => ipcRenderer.invoke('workspace:save', snapshot),
  getAgentDependencies: () => ipcRenderer.invoke('system:agent-dependencies'),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || null;
    } catch {
      return null;
    }
  },
  createTerminal: (options) => ipcRenderer.invoke('terminal:create', options),
  attachTerminal: (id) => ipcRenderer.invoke('terminal:attach', id),
  detachTerminal: (id) => ipcRenderer.send('terminal:detach', { id }),
  writeTerminal: (id, data) => ipcRenderer.send('terminal:write', { id, data }),
  submitTerminal: (id, text) => ipcRenderer.invoke('terminal:submit', { id, text }),
  resizeTerminal: (id, cols, rows) => ipcRenderer.send('terminal:resize', { id, cols, rows }),
  killTerminal: (id) => ipcRenderer.send('terminal:kill', { id }),
  onTerminalData: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('terminal:data', listener);
    return () => ipcRenderer.removeListener('terminal:data', listener);
  },
  onTerminalExit: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('terminal:exit', listener);
    return () => ipcRenderer.removeListener('terminal:exit', listener);
  },
  onTerminalProcess: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('terminal:process', listener);
    return () => ipcRenderer.removeListener('terminal:process', listener);
  },
});
