const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("pet", {
  onInit: cb => ipcRenderer.on("pet-init", (_event, data) => cb(data)),
  onState: cb => ipcRenderer.on("pet-state", (_event, state) => cb(state)),
  onCursor: cb => ipcRenderer.on("pet-cursor", (_event, point) => cb(point)),
  setInteractive: value => ipcRenderer.send("pet-interactive", Boolean(value)),
  dragBegin: () => ipcRenderer.send("pet-drag-begin"),
  dragMove: (dx, dy) => ipcRenderer.send("pet-drag-move", { dx, dy }),
  dragEnd: () => ipcRenderer.send("pet-drag-end"),
  setCardMode: mode => ipcRenderer.send("pet-card-mode", mode),
  openApp: () => ipcRenderer.send("pet-open-app"),
  quit: () => ipcRenderer.send("pet-quit"),
});
