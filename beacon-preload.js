// Bridge for the beacon dot window (only the few calls it needs)
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('beacon', {
  onStatus: (fn) => ipcRenderer.on('beacon', (_e, s) => fn(s)),
  down: (x, y, via, history) => ipcRenderer.send('beacon:down', x, y, String(via || ''), String(history || '')),
  up: () => ipcRenderer.send('beacon:up'),
  hover: (buttons) => ipcRenderer.send('beacon:hover', Number(buttons) || 0),
  // diagnostics (written to the log by the app)
  diag: (text) => ipcRenderer.send('beacon:diag', String(text).slice(0, 300)),
  dump: (why, history, state) => ipcRenderer.send('beacon:dump', String(why), String(history).slice(0, 8000), state),
  onStateRequest: (fn) => ipcRenderer.on('beacon:state?', () => ipcRenderer.send('beacon:state', fn())),
  onDumpRequest: (fn) => ipcRenderer.on('beacon:dump?', (_e, why) => fn(String(why))),
  // health check: the app asks "are you alive?" every 15 s
  onPing: () => ipcRenderer.on('beacon:ping', () => ipcRenderer.send('beacon:pong')),
})
