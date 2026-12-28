const { app, ipcMain, MessageChannelMain } = require("electron");
const { execFile, spawn } = require("node:child_process");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const { promisify } = require("node:util");

const exec = promisify(execFile);
const isProfile = (height, fps) => [480, 720, 1080, 1440].includes(height) && [30, 60].includes(fps);

function readFrames(stream, onHeader, onFrame, onError) {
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
        onHeader();
        // Only a fully populated packet is ever exposed to the renderer.
        packet = Buffer.allocUnsafeSlow(width * height * 3 / 2);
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

  function closeInput(input) {
    if (!input) return;
    clearTimeout(input.timeout);
    input.child.stdin.destroy();
    input.child.kill();
    input.audio?.stdin.destroy();
    input.audio?.kill();
  }

  function stop(session, reason) {
    if (active !== session) return;
    active = undefined;
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.backgroundThrottling = true;
    }
    if (reason) session.port.postMessage({ type: "end", reason });
    session.port.close();
    closeInput(session.current);
    closeInput(session.pending);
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

    const { port1, port2 } = new MessageChannelMain();
    const state = { request, port: port1, requested: false, borderVisible: true, height, fps };
    active = state;
    event.sender.backgroundThrottling = false;

    function startAudio(input) {
      if (!input.source.startsWith("w:")) return;
      const audio = spawn(executable, ["audio", input.source], {
        windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      });
      input.audio = audio;
      const report = (status) => {
        if (active === state && state.current === input) port1.postMessage({ type: "audio-status", status });
      };
      const audioMessages = createInterface({ input: audio.stderr, crlfDelay: Infinity });
      audioMessages.on("line", (line) => {
        const match = /^AUDIO (ready|unavailable)$/.exec(line);
        if (match) report(match[1]);
      });
      audio.on("error", () => report("unavailable"));
      audio.on("close", () => report("unavailable"));
      readAudioPackets(audio.stdout, (pcm) => {
        if (active !== state || state.current !== input || !input.audioRequested) return;
        input.audioRequested = false;
        port1.postMessage({ type: "audio", pcm });
      });
    }

    // Keep one native request ahead of the renderer. Never queue more than
    // one complete frame if the encoder or the UI stalls.
    function deliver(input) {
      if (!input.frame || !state.requested) return;
      state.requested = false;
      if (!input.prefetched) input.child.stdin.write("frame\n");
      input.prefetched = false;
      port1.postMessage(input.frame);
      input.frame = undefined;
    }

    // Switch only at a frame boundary. Keep serving the old source until the
    // replacement has a complete frame and the renderer can consume it.
    function commitSwitch() {
      const next = state.pending;
      if (!next?.frame || next.borderPending || !state.requested) return false;
      const previous = state.current;
      state.current = next;
      state.pending = undefined;
      clearTimeout(next.timeout);
      closeInput(previous);
      port1.postMessage({ type: "switched" });
      deliver(next);
      startAudio(next);
      return true;
    }

    function openVideo(id, switching) {
      const child = spawn(executable, ["run", id, String(state.height), String(state.fps)], {
        windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      });
      const input = { source: id, child, borderPending: false, audioRequested: false };
      function fail(reason) {
        if (active !== state) return;
        if (state.current === input) return stop(state, reason);
        if (state.pending !== input) return;
        state.pending = undefined;
        closeInput(input);
        port1.postMessage({ type: "switch-error", reason });
      }

      let diagnostic = "";
      const messages = createInterface({ input: child.stderr, crlfDelay: Infinity });
      messages.on("line", (line) => {
        const result = /^BORDER (on|off|denied|failed)$/.exec(line);
        if (!result) {
          diagnostic = (diagnostic + line + "\n").slice(0, 500);
        } else if (active === state && input.borderPending) {
          input.borderPending = false;
          const status = result[1];
          if (state.pending === input) {
            if (status !== "off") return fail("O Windows não permitiu manter a borda desativada.");
            commitSwitch();
          } else if (state.current === input) {
            if (status === "on" || status === "off") state.borderVisible = status === "on";
            port1.postMessage({ type: "border", status });
          }
        }
      });
      child.on("error", () => fail("Não foi possível iniciar o capturador nativo."));
      child.stdin.on("error", () => fail("A comunicação com o capturador nativo foi interrompida."));
      child.on("close", (code) => {
        fail(code === 0 ? "A fonte de vídeo foi encerrada." :
          diagnostic.trim() || "O Windows encerrou a captura da fonte selecionada.");
      });
      readFrames(child.stdout, () => {
        // Start the next GPU read while the current packet crosses the pipe.
        if (active !== state || state.current !== input || !state.requested) return;
        input.prefetched = true;
        child.stdin.write("frame\n");
      }, (frame) => {
        if (active !== state) return;
        if (state.pending === input) {
          input.frame = frame;
          commitSwitch();
        } else if (state.current === input) {
          input.frame = frame;
          deliver(input);
        }
      }, fail);

      if (switching) {
        state.pending = input;
        input.timeout = setTimeout(() => fail("A nova fonte não respondeu a tempo."), 8000);
        if (!state.borderVisible) {
          input.borderPending = true;
          child.stdin.write("border off\n");
        }
      } else {
        state.current = input;
        startAudio(input);
      }
      child.stdin.write("frame\n");
    }

    openVideo(source, false);
    port1.on("message", ({ data }) => {
      if (active !== state || !data) return;
      const input = state.current;
      if (data.type === "pull" && !state.requested) {
        state.requested = true;
        if (!commitSwitch()) deliver(input);
      } else if (data.type === "switch") {
        if (state.pending || input.borderPending || !sourceIds.has(data.source)) {
          port1.postMessage({ type: "switch-error", reason: "A nova fonte está indisponível." });
          return;
        }
        sourceIds.clear();
        openVideo(data.source, true);
      } else if (input.audio && data.type === "pull-audio") {
        input.audioRequested = true;
      } else if (data.type === "profile" && isProfile(data.height, data.fps)) {
        state.height = data.height;
        state.fps = data.fps;
        const profile = `profile ${data.height} ${data.fps}\n`;
        input.child.stdin.write(profile);
        state.pending?.child.stdin.write(profile);
      } else if (data.type === "border" && typeof data.visible === "boolean" && !input.borderPending) {
        if (state.pending) return port1.postMessage({ type: "border", status: "failed" });
        input.borderPending = true;
        input.child.stdin.write(data.visible ? "border on\n" : "border off\n");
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
