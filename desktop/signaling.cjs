const { app, ipcMain, MessageChannelMain } = require("electron");
const { spawn } = require("node:child_process");
const { join } = require("node:path");
const WebSocket = require("ws");
const {
  SIGNAL_PORT, MAX_MESSAGE, advertisedEndpoint, discoverPublicAddress, usesStun, encodeInvite, parseInvite, openPinnedWebSocket,
} = require("./invite.cjs");

function startLocalService(state) {
  const executable = app.isPackaged
    ? join(process.resourcesPath, "dstream-signaling.exe")
    : join(app.getAppPath(), "signaling", "target", "release", "dstream-signaling.exe");
  const child = spawn(executable, [], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  state.child = child;
  child.stdin.on("error", () => {});
  state.childExited = new Promise(resolve => child.once("close", resolve));
  return new Promise((resolve, reject) => {
    let line = "";
    const timer = setTimeout(() => reject(new Error("O sinalizador local não respondeu.")), 4500);
    const fail = error => {
      clearTimeout(timer);
      const reason = error?.code === "ENOENT" ? "O sinalizador local está ausente. Execute o build completo."
        : "Não foi possível abrir a porta TCP 8787 no PC transmissor.";
      reject(new Error(reason));
    };
    const read = chunk => {
      line += chunk;
      const end = line.indexOf("\n");
      if (end < 0 && line.length <= 1024) return;
      clearTimeout(timer);
      child.stdout.removeListener("data", read);
      try {
        const result = JSON.parse(line.slice(0, end));
        if (!/^[A-Za-z0-9]{8}$/.test(result.code) || !/^[a-f0-9]{32}$/.test(result.token)
            || !/^[a-f0-9]{32}$/.test(result.hostToken) || !/^[a-f0-9]{64}$/.test(result.fingerprint)) throw new Error();
        resolve(result);
      } catch {
        reject(new Error("O sinalizador local retornou uma configuração inválida."));
      }
    };
    child.stdout.on("data", read);
    child.once("error", fail);
    child.once("exit", fail);
  });
}

function registerSignalingHandler(window, appPage) {
  let active;
  let hostExited = Promise.resolve();

  function verify(event) {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== appPage) {
      throw new Error("A origem não tem autorização para controlar a sinalização.");
    }
  }

  function stop(state, reason) {
    if (active !== state) return;
    active = undefined;
    if (reason) state.port.postMessage({ type: "failure", message: reason });
    state.port.close();
    state.socket?.terminate();
    state.abort.abort();
    if (state.child) {
      if (state.hostConnected) {
        // Let the native service notify spectators before closing the process pipe.
        const deadline = setTimeout(() => state.child.stdin.end(), 2500);
        deadline.unref();
        void state.childExited.then(() => clearTimeout(deadline));
      } else {
        state.child.stdin.end();
      }
    }
  }

  ipcMain.handle("signaling:open", async (event, request, mode, value) => {
    verify(event);
    if (active) throw new Error("Já existe uma conexão de sinalização aberta.");
    if (typeof request !== "string" || !/^[a-f0-9-]{36}$/.test(request)
        || typeof value !== "string" || value.length > 300 || !["host", "viewer"].includes(mode)) {
      throw new Error("Pedido de sinalização inválido.");
    }
    value = value.trim();
    let endpoint = mode === "host" ? advertisedEndpoint(value) : parseInvite(value);
    const { port1, port2 } = new MessageChannelMain();
    const state = { request, port: port1, abort: new AbortController() };
    active = state;
    port1.on("close", () => stop(state));
    port1.on("message", ({ data }) => {
      if (active !== state || state.socket?.readyState !== WebSocket.OPEN || typeof data !== "string") return;
      if (Buffer.byteLength(data) > MAX_MESSAGE || state.socket.bufferedAmount > MAX_MESSAGE * 4) return;
      state.socket.send(data);
    });
    port1.start();
    event.sender.postMessage("signaling:port", { request }, [port2]);

    try {
      let connection = endpoint;
      let auth = { type: "join", code: endpoint.code, token: endpoint.token };
      let invite;
      if (mode === "host") {
        await hostExited;
        if (active !== state) return;
        const started = startLocalService(state);
        hostExited = state.childExited;
        const [credentials, publicAddress] = await Promise.all([
          started,
          value === "" ? discoverPublicAddress(state.abort.signal) : undefined,
        ]);
        if (active !== state) return;
        if (publicAddress && publicAddress !== endpoint.address) {
          endpoint = { ...endpoint, address: publicAddress, localAddress: endpoint.address };
        }
        invite = encodeInvite({ ...endpoint, ...credentials });
        connection = { address: "127.0.0.1", port: SIGNAL_PORT, fingerprint: credentials.fingerprint };
        auth = { type: "host", token: credentials.hostToken };
      }

      const routes = connection.localAddress
        ? [{ ...connection, address: connection.localAddress, port: SIGNAL_PORT }, connection]
        : [connection];
      const sockets = routes.map(route => openPinnedWebSocket(route, state.abort.signal));
      let remaining = sockets.length;
      let pinFailure;
      for (const socket of sockets) {
        socket.once("open", () => {
          if (active !== state || state.socket) return;
          state.socket = socket;
          for (const other of sockets) {
            if (other !== socket) other.terminate();
          }
          state.hostConnected = mode === "host";
          port1.postMessage({ type: "setup", invite, internet: usesStun(endpoint.address) });
          socket.send(JSON.stringify(auth));
        });
        socket.on("message", (data, binary) => {
          if (active === state && state.socket === socket && !binary) port1.postMessage(data.toString());
        });
        socket.on("error", error => {
          if (error.code === "DSTREAM_PIN_MISMATCH") pinFailure = error.message;
        });
        socket.once("close", () => {
          if (active !== state) return;
          if (state.socket === socket) {
            stop(state, "A conexão de sinalização foi encerrada.");
          } else if (--remaining === 0 && !state.socket) {
            stop(state, pinFailure ??
              "Não foi possível acessar a sinalização. Confira se a live está aberta e se a porta está acessível.");
          }
        });
      }
    } catch (error) {
      stop(state, error instanceof Error ? error.message : "Não foi possível abrir a sinalização.");
    }
  });

  ipcMain.handle("signaling:close", (event, request) => {
    verify(event);
    if (active?.request === request) stop(active);
  });
  window.webContents.on("render-process-gone", () => { if (active) stop(active); });
  window.on("closed", () => { if (active) stop(active); });
}

module.exports = { registerSignalingHandler };
