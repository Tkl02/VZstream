const { app, ipcMain, MessageChannelMain } = require("electron");
const { spawn, execFile } = require("node:child_process");
const { join } = require("node:path");
const WebSocket = require("ws");
const {
  MAX_INVITE, MAX_MESSAGE, advertisedEndpoint, directRoutes, isPublic, encodeInvite, parseInvite, openPinnedWebSocket,
} = require("./invite.cjs");

const { promisify } = require("node:util");
const query = promisify(execFile);
const { openGateway } = require("./gateway.cjs");

async function ownedUdp(state, port) {
  const { stdout } = await query(state.executable, ["--udp-owner", String(port), state.gateway.local],
    { windowsHide:true, timeout:1500, maxBuffer:128 });
  return app.getAppMetrics().some(metric => metric.pid === Number(stdout.trim()));
}

// Advertise the actual WebRTC socket's translation as an additional ICE candidate.
// Never map ports from received signaling messages or generic renderer requests.
async function mapMedia(state, message) {
  const gateway = state.gateway;
  const { peer, data } = message;
  const fields = data?.candidate?.split(/\s+/);
  if (!gateway || !state.viewers.has(peer) || !fields || fields[1] !== "1" ||
      fields[2]?.toLowerCase() !== "udp" || fields[6] !== "typ" || fields[7] !== "host" ||
      (fields[4] !== gateway.local && !fields[4]?.endsWith(".local"))) return;
  const internal = Number(fields[5]);
  if (!Number.isInteger(internal) || internal < 1024 || internal > 65535) return;
  const key = peer + ":" + internal;
  let entry = state.media.get(key);
  if (!entry) {
    if (state.media.size >= 24) return;
    entry = { peer };
    state.media.set(key, entry);
    const current = () => state.media.get(key) === entry && !state.abort.signal.aborted;
    const lost = () => {
      if (current()) {
        state.media.delete(key);
        state.port.postMessage({type:"warning", message:"O roteador não renovou uma rota de vídeo."});
      }
    };
    entry.lease = gateway.media(internal, async () => current() && await ownedUdp(state, internal) && current(), lost);
    entry.lease.catch(() => {
      if (!current()) return;
      state.media.delete(key);
      state.port.postMessage({type:"warning",message:"Porta de mídia indisponível no roteador. Tentando as rotas diretas restantes."});
    });
  }
  const lease = await entry.lease;
  if (state.media.get(key) !== entry || state.socket?.readyState !== WebSocket.OPEN) return;
  const candidate = ["candidate:gw"+internal,1,"udp",1694498815,lease.address,lease.port,
    "typ","srflx","raddr",gateway.local,"rport",internal].join(" ");
  state.socket.send(JSON.stringify({ type:"ice", peer, data:{...data,candidate} }));
}

function releaseMedia(state, peer) {
  for (const [key, entry] of state.media) {
    if (peer && peer !== entry.peer) continue;
    state.media.delete(key);
    void entry.lease.then(lease => lease.release()).catch(() => {});
  }
}

function startLocalService(state) {
  const executable = app.isPackaged
    ? join(process.resourcesPath, "dstream-signaling.exe")
    : join(app.getAppPath(), "signaling", "target", "release", "dstream-signaling.exe");
  state.executable = executable;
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
        : "Não foi possível abrir uma porta TCP no PC transmissor.";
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
        if (!Number.isInteger(result.port) || result.port < 1024 || result.port > 65535 || !/^[A-Za-z0-9]{8}$/.test(result.code) || !/^[a-f0-9]{64}$/.test(result.token)
            || !/^[a-f0-9]{64}$/.test(result.hostToken) || !/^[a-f0-9]{64}$/.test(result.fingerprint)) throw new Error();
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

function registerSignalingHandler(window, appPage, isBroadcasting) {
  let active;
  let hostExited = Promise.resolve();

  function verify(event) {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== appPage) {
      throw new Error("A origem não tem autorização para controlar a sinalização.");
    }
  }

  function stop(state, reason, retryable = false) {
    if (active !== state) return;
    active = undefined;
    if (reason) state.port.postMessage({ type: "failure", message: reason, retryable });
    state.port.close();
    state.socket?.terminate();
    state.abort.abort();
    releaseMedia(state);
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

  ipcMain.handle("signaling:open", async (event, request, mode, value, allowMapping) => {
    verify(event);
    if (active) throw new Error("Já existe uma conexão de sinalização aberta.");
    if (typeof request !== "string" || !/^[a-f0-9-]{36}$/.test(request)
        || typeof value !== "string" || value.length > MAX_INVITE || !["host", "viewer"].includes(mode)) {
      throw new Error("Pedido de sinalização inválido.");
    }
    if (mode === "host" && !isBroadcasting()) throw new Error("Selecione uma fonte de captura primeiro.");
    value = value.trim();
    const endpoint = mode === "host" ? (value ? advertisedEndpoint(value) : {}) : parseInvite(value);
    const { port1, port2 } = new MessageChannelMain();
    const state = { media:new Map(), viewers:new Set(), request, port: port1, abort: new AbortController() };
    active = state;
    if (mode === "host") {
      const watchdog = setInterval(() => {
        if (!isBroadcasting()) stop(state, "A captura foi encerrada.");
      }, 1000);
      state.abort.signal.addEventListener("abort", () => clearInterval(watchdog), {once:true});
    }
    port1.on("close", () => stop(state));
    port1.on("message", ({ data }) => {
      if (active !== state || state.socket?.readyState !== WebSocket.OPEN || typeof data !== "string") return;
      if (Buffer.byteLength(data) > MAX_MESSAGE || state.socket.bufferedAmount > MAX_MESSAGE * 4) return;
      if (mode === "host" && state.gateway) {
        let message;
        try { message = JSON.parse(data); } catch { return; }
        if (message?.type === "ice") void mapMedia(state, message).catch(() => {});
        if (message?.type === "release" && message.peer) {
          releaseMedia(state, message.peer);
          return;
        }
      }
      state.socket.send(data);
    });
    port1.start();
    event.sender.postMessage("signaling:port", { request }, [port2]);

    try {
      let routes = endpoint.routes;
      let fingerprint = endpoint.fingerprint;
      let auth = { type: "join", code: endpoint.code, token: endpoint.token };
      let invite;
      if (mode === "host") {
        await hostExited;
        if (active !== state) return;
        const started = startLocalService(state);
        hostExited = state.childExited;
        const credentials = await started;
        if (active !== state) return;
        if (value && endpoint.address === value) endpoint.port = credentials.port;
        const direct = value ? [endpoint] : directRoutes(credentials.port, credentials.ipv6);
        const advertise = () => {
          const advertised = direct.slice();
          if (state.gateway && !direct.some(r => r.address === state.gateway.address && r.port === state.gateway.port)) advertised.unshift({address:state.gateway.address, port:state.gateway.port});
          invite = advertised.length ? encodeInvite({...credentials, routes:advertised}) : undefined;
          state.setup = {type:"setup", invite, internet:advertised.some(r => isPublic(r.address)), mapped:!!state.gateway};
        };
        if (!value && allowMapping === true && credentials.gateway) {
          state.gateway = await openGateway(credentials.gateway, credentials.port, state.abort.signal, () => {
            if (active !== state) return;
            state.gateway = undefined;
            releaseMedia(state);
            advertise();
            port1.postMessage(state.setup);
            port1.postMessage({type:"warning",message:"A rota do roteador expirou. Copie o novo convite para as rotas restantes."});
          });
        }
        if (active !== state) return;
        advertise();
        if (!invite) throw Error("Nenhuma interface de rede disponível. Conecte o PC a uma rede.");
        state.rotate = token => {
          credentials.token = token;
          state.viewers.clear();
          releaseMedia(state);
          advertise();
          port1.postMessage({...state.setup, rotated:true});
        };
        routes = [{ address:"127.0.0.1", port:credentials.port }];
        fingerprint = credentials.fingerprint;
        auth = { type:"host", token:credentials.hostToken };
      }

      const sockets = routes.map(route => openPinnedWebSocket({...route, fingerprint}, state.abort.signal));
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
          if (state.setup) port1.postMessage(state.setup);
          socket.send(JSON.stringify(auth));
        });
        socket.on("message", (data, binary) => {
          if (active !== state || state.socket !== socket || binary) return;
          if (state.hostConnected) {
            const msg = JSON.parse(data.toString());
            if (msg.type === "viewer") state.viewers.add(msg.peer);
            if (msg.type === "left") {
              state.viewers.delete(msg.peer);
              releaseMedia(state, msg.peer);
            }
            if (msg.type === "rotated") return state.rotate(msg.token);
          }
          port1.postMessage(data.toString());
        });
        socket.on("error", error => {
          if (error.code === "DSTREAM_PIN_MISMATCH") pinFailure = error.message;
        });
        socket.once("close", code => {
          if (active !== state) return;
          if (state.socket === socket) {
            stop(state, "A conexão de sinalização foi encerrada.", mode === "viewer" && code === 1006);
          } else if (--remaining === 0 && !state.socket) {
            stop(state, pinFailure ??
              "Nenhuma rota direta acessível. A sala pode ter encerrado ou a rede pode bloquear conexões de entrada.");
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
