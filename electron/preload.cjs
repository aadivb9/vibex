const { contextBridge, ipcRenderer, webUtils } = require('electron');

const TERMINAL_INPUT_CHUNK_SIZE = 64 * 1024;

contextBridge.exposeInMainWorld('relay', {
  chooseFolder: () => ipcRenderer.invoke('workspace:choose-folder'),
  bootstrapWorkspace: () => ipcRenderer.invoke('workspace:bootstrap'),
  saveWorkspace: (snapshot) => ipcRenderer.invoke('workspace:save', snapshot),
  getAgentDependencies: () => ipcRenderer.invoke('system:agent-dependencies'),
  getGitBranch: (cwd) => ipcRenderer.invoke('workspace:git-branch', cwd),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  readFileReference: (reference) => ipcRenderer.invoke('workspace:read-file-reference', reference),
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
  writeTerminal: (id, data) => {
    if (typeof data !== 'string') return;
    for (let offset = 0; offset < data.length;) {
      let end = Math.min(offset + TERMINAL_INPUT_CHUNK_SIZE, data.length);
      // Avoid splitting a Unicode surrogate pair between PTY writes.
      if (
        end < data.length &&
        data.charCodeAt(end - 1) >= 0xd800 &&
        data.charCodeAt(end - 1) <= 0xdbff &&
        data.charCodeAt(end) >= 0xdc00 &&
        data.charCodeAt(end) <= 0xdfff
      ) {
        end -= 1;
      }
      ipcRenderer.send('terminal:write', {
        id,
        data: data.slice(offset, end),
      });
      offset = end;
    }
  },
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
  onTerminalCwd: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('terminal:cwd', listener);
    return () => ipcRenderer.removeListener('terminal:cwd', listener);
  },
});
