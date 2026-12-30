const { app, ipcMain, MessageChannelMain } = require("electron");
const { connect, endpoint } = require("./cloud-session.cjs");
const config = require("./worker.json");

function registerSignalingHandler(window, appPage, isBroadcasting) {
  let active;
  const local = !app.isPackaged && process.argv.includes("--local-signal");

  function verify(event) {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== appPage) throw Error("Origem de sinalização inválida.");
  }

  function stop(state, message, retryable = false, fatal = false) {
    if (!state || state !== active) return;
    active = undefined;
    clearInterval(state.timer);
    state.link?.close();
    if (message) state.port.postMessage({type:"failure",message,retryable,fatal});
    state.port.close();
  }

  ipcMain.handle("signaling:open", (event, request, mode, value) => {
    verify(event);
    if (active) throw Error("Já existe uma sala aberta.");
    if (typeof request !== "string" || !/^[a-f0-9-]{36}$/.test(request)
        || typeof value !== "string" || value.length > 128 || !["host","viewer"].includes(mode)) {
      throw Error("Pedido de sinalização inválido.");
    }
    const owner = mode === "host";
    if (owner && !isBroadcasting()) throw Error("Selecione uma fonte de captura primeiro.");
    const url = local ? "ws://127.0.0.1:8787/v1" : endpoint(config.url);
    const { port1, port2 } = new MessageChannelMain();
    const state = {request,port:port1};
    active = state;
    try {
      state.link = connect(url, owner, value.trim(), data => {
        if (state === active) port1.postMessage(data);
      }, (reason,retry) => stop(state, reason, retry));
      if (owner) state.timer = setInterval(()=>{
        if (!isBroadcasting()) stop(state, "A captura foi encerrada.", false, true);
      },1000);
      port1.on("close", () => stop(state));
      port1.on("message", ({data}) => {
        if (state === active) state.link.post(data);
      });
      port1.start();
      event.sender.postMessage("signaling:port", { request }, [port2]);
    } catch (error) {
      stop(state);
      port2.close();
      throw error;
    }
  });
  ipcMain.handle("signaling:close", (event,request) => {
    verify(event);
    if (active?.request === request) stop(active);
  });
  window.webContents.on("render-process-gone", () => stop(active));
  window.on("closed", () => stop(active));
  app.on("before-quit", () => stop(active));
}

module.exports = {registerSignalingHandler};
