const { contextBridge, ipcRenderer } = require("electron");

ipcRenderer.on("capture:port", (event, message) => {
  window.postMessage({ type: "dstream-capture-port", request: message.request }, window.location.origin, event.ports);
});

contextBridge.exposeInMainWorld("dstreamCapture", {
  list: () => ipcRenderer.invoke("capture:list"),
  start: (request, source, height, fps) => ipcRenderer.invoke("capture:start", request, source, height, fps),
  stop: (request) => ipcRenderer.invoke("capture:stop", request),
});

ipcRenderer.on("signaling:port", (event, message) => {
  window.postMessage({ type: "dstream-signaling-port", request: message.request }, window.location.origin, event.ports);
});

contextBridge.exposeInMainWorld("dstreamSignaling", {
  open: (request, mode, value) => ipcRenderer.invoke("signaling:open", request, mode, value),
  close: request => ipcRenderer.invoke("signaling:close", request),
});

contextBridge.exposeInMainWorld("dstreamUpdates", {
  check: () => ipcRenderer.send("updates:check"),
  onStatus: (listener) => {
    ipcRenderer.on("updates:status", (_event, state) => listener(state));
  },
});
