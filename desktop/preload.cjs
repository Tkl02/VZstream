const { contextBridge, ipcRenderer } = require("electron");

ipcRenderer.on("capture:port", (event, message) => {
  window.postMessage({ type: "dstream-capture-port", request: message.request }, window.location.origin, event.ports);
});

contextBridge.exposeInMainWorld("dstreamCapture", {
  list: () => ipcRenderer.invoke("capture:list"),
  start: (request, source, height, fps) => ipcRenderer.invoke("capture:start", request, source, height, fps),
  stop: (request) => ipcRenderer.invoke("capture:stop", request),
});

contextBridge.exposeInMainWorld("dstreamSignaling", {
  ensureLocal: () => ipcRenderer.invoke("signaling:ensure-local"),
});
