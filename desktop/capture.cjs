const { app, ipcMain, MessageChannelMain, Notification } = require("electron");
const { execFile, spawn } = require("node:child_process");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const { promisify } = require("node:util");

const exec = promisify(execFile);
const isProfile = (height, fps) => [480, 720, 1080, 1440].includes(height) && [30, 60].includes(fps);

function readFrames(stream, onFrame, onError) {
  const header = Buffer.alloc(8);
  let headerRead = 0;
  let packet;
  let packetRead = 0;
  let width;
  let height;

  stream.on("data", (chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (!packet) {
        const length = Math.min(header.length - headerRead, chunk.length - offset);
        chunk.copy(header, headerRead, offset, offset + length);
        offset += length;
        headerRead += length;
        if (headerRead < header.length) return;
        width = header.readUInt32LE(0);
        height = header.readUInt32LE(4);
        if (width < 2 || height < 2 || width > 2560 || height > 1440 || width % 2 || height % 2) {
          stream.destroy();
          onError("O capturador retornou um quadro inválido.");
          return;
        }
        packet = Buffer.alloc(width * height * 3 / 2);
        packetRead = 0;
      }
      const length = Math.min(packet.length - packetRead, chunk.length - offset);
      chunk.copy(packet, packetRead, offset, offset + length);
      offset += length;
      packetRead += length;
      if (packetRead === packet.length) {
        onFrame({ type: "frame", width, height, pixels: packet });
        packet = undefined;
        headerRead = 0;
      }
    }
  });
}

const audioPacketBytes = 480 * 2 * 2;

function readAudioPackets(stream, onPacket) {
  let packet = Buffer.alloc(audioPacketBytes);
  let written = 0;
  stream.on("data", (chunk) => {
    for (let offset = 0; offset < chunk.length;) {
      const size = Math.min(packet.length - written, chunk.length - offset);
      chunk.copy(packet, written, offset, offset + size);
      offset += size;
      written += size;
      if (written === packet.length) {
        onPacket(packet);
        packet = Buffer.alloc(audioPacketBytes);
        written = 0;
      }
    }
  });
}

function warnSharedAudio(window) {
  if (!Notification.isSupported()) return;
  const notice = new Notification({
    title: "DStream · Transmissão sem áudio",
    body: "O Windows mistura o som de várias janelas. Para retomar o áudio, deixe aberta só a janela transmitida desse aplicativo.",
    silent: true,
  });
  notice.on("click", () => {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
  notice.show();
  return notice;
}

function registerCaptureHandlers(window, appPage) {
  const executable = app.isPackaged
    ? join(process.resourcesPath, "dstream-capture.exe")
    : join(app.getAppPath(), "capture", "target", "release", "dstream-capture.exe");
  let sourceIds = new Set();
  let active;
  let enumerating = false;

  function verify(event) {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== appPage) {
      throw new Error("A origem não tem autorização para controlar a captura.");
    }
  }

  function stop(session, reason) {
    if (active !== session) return;
    active = undefined;
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.backgroundThrottling = true;
    }
    if (reason) session.port.postMessage({ type: "end", reason });
    session.port.close();
    session.child.stdin.destroy();
    session.child.kill();
    clearTimeout(session.noticeTimer);
    session.notice?.close();
    session.audio?.stdin.destroy();
    session.audio?.kill();
  }

  ipcMain.handle("capture:list", async (event) => {
    verify(event);
    if (enumerating) throw new Error("O DStream já está buscando fontes.");
    enumerating = true;
    sourceIds.clear();
    try {
      const { stdout } = await exec(executable, ["list"], { windowsHide: true, timeout: 7000, maxBuffer: 256 * 1024 });
      const nativeHandle = window.getNativeWindowHandle();
      const hwnd = nativeHandle.length === 8 ? nativeHandle.readBigUInt64LE(0) : BigInt(nativeHandle.readUInt32LE(0));
      const items = JSON.parse(stdout).filter(({ id }) => id !== `w:${process.pid}:${hwnd.toString(16)}`);
      sourceIds = new Set(items.map(({ id }) => id));
      return items;
    } catch {
      throw new Error("Não foi possível listar as fontes com o capturador do Windows.");
    } finally {
      enumerating = false;
    }
  });

  ipcMain.handle("capture:start", (event, request, source, height, fps) => {
    verify(event);
    if (active) throw new Error("Já existe uma captura em andamento.");
    if (typeof request !== "string" || !/^[a-f0-9-]{36}$/.test(request) ||
        !sourceIds.has(source) || !isProfile(height, fps)) {
      throw new Error("A fonte ou a qualidade selecionada é inválida.");
    }
    sourceIds.clear();

    const child = spawn(executable, ["run", source, String(height), String(fps)], {
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
    const audio = source.startsWith("w:") ? spawn(executable, ["audio", source], {
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    }) : undefined;
    const { port1, port2 } = new MessageChannelMain();
    const state = { request, child, audio, port: port1, requested: false, audioRequested: false, borderPending: false };
    active = state;
    event.sender.backgroundThrottling = false;
    let diagnostic = "";
    const messages = createInterface({ input: child.stderr, crlfDelay: Infinity });
    messages.on("line", (line) => {
      const result = /^BORDER (on|off|denied|failed)$/.exec(line);
      if (!result) {
        diagnostic = (diagnostic + line + "\n").slice(0, 500);
      } else if (active === state && state.borderPending) {
        state.borderPending = false;
        port1.postMessage({ type: "border", status: result[1] });
      }
    });
    child.on("error", () => stop(state, "Não foi possível iniciar o capturador nativo."));
    child.stdin.on("error", () => stop(state, "A comunicação com o capturador nativo foi interrompida."));
    child.on("close", (code) => {
      stop(state, code === 0 ? "A fonte de vídeo foi encerrada." :
        diagnostic.trim() || "O Windows encerrou a captura da fonte selecionada.");
    });
    readFrames(child.stdout, (frame) => {
      if (active !== state || !state.requested) return;
      state.requested = false;
      port1.postMessage(frame);
    }, (reason) => stop(state, reason));

    if (audio) {
      const audioMessages = createInterface({ input: audio.stderr, crlfDelay: Infinity });
      audioMessages.on("line", (line) => {
        const match = /^AUDIO (ready|shared|unavailable)$/.exec(line);
        if (active === state && match) {
          const status = match[1];
          port1.postMessage({ type: "audio-status", status });
          clearTimeout(state.noticeTimer);
          state.notice?.close();
          state.notice = undefined;
          if (status === "shared") {
            // Pause immediately, but don't notify for a transient popup.
            state.noticeTimer = setTimeout(() => {
              if (active === state) state.notice = warnSharedAudio(window);
            }, 750);
          }
        }
      });
      const reportAudioUnavailable = () => {
        clearTimeout(state.noticeTimer);
        state.notice?.close();
        if (active === state) port1.postMessage({ type: "audio-status", status: "unavailable" });
      };
      audio.on("error", reportAudioUnavailable);
      audio.on("close", reportAudioUnavailable);
      readAudioPackets(audio.stdout, (pcm) => {
        if (active !== state || !state.audioRequested) return;
        state.audioRequested = false;
        port1.postMessage({ type: "audio", pcm });
      });
    }

    port1.on("message", ({ data }) => {
      if (active !== state || !data) return;
      if (data.type === "pull" && !state.requested) {
        state.requested = true;
        child.stdin.write("frame\n");
      } else if (audio && data.type === "pull-audio") {
        state.audioRequested = true;
      } else if (data.type === "profile" && isProfile(data.height, data.fps)) {
        child.stdin.write(`profile ${data.height} ${data.fps}\n`);
      } else if (data.type === "border" && typeof data.visible === "boolean" && !state.borderPending) {
        state.borderPending = true;
        child.stdin.write(data.visible ? "border on\n" : "border off\n");
      }
    });
    port1.on("close", () => stop(state));
    port1.start();
    event.sender.postMessage("capture:port", { request }, [port2]);
  });

  ipcMain.handle("capture:stop", (event, request) => {
    verify(event);
    if (active?.request === request) stop(active);
  });
  window.webContents.on("render-process-gone", () => { if (active) stop(active); });
  window.on("closed", () => { if (active) stop(active); });
  return () => Boolean(active);
}

module.exports = { registerCaptureHandlers };
