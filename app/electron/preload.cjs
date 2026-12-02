const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('netsim', {
  agentUrl: () => ipcRenderer.invoke('agent-url'),
  agentLog: () => ipcRenderer.invoke('agent-log'),
  restartAgent: () => ipcRenderer.invoke('agent-restart'),
  onAgentLog: (cb) => ipcRenderer.on('agent-log', (_e, s) => cb(s)),
  saveFile: (opts) => ipcRenderer.invoke('save-file', opts),
  openFile: (opts) => ipcRenderer.invoke('open-file', opts),
  openInWireshark: (opts) => ipcRenderer.invoke('open-in-wireshark', opts),
});
