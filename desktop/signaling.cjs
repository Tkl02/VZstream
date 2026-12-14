const { app, ipcMain } = require("electron");
const { spawn } = require("node:child_process");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const healthUrl = "http://127.0.0.1:8787/health";

async function probe() {
  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(450), redirect: "error" });
    await response.body?.cancel();
    if (response.headers.get("x-dstream-signaling") !== "1") return "occupied";
    return response.ok ? "ready" : "closing";
  } catch {
    return "offline";
  }
}

async function startLocalService() {
  const executable = app.isPackaged
    ? join(process.resourcesPath, "dstream-signaling.exe")
    : join(app.getAppPath(), "signaling", "target", "release", "dstream-signaling.exe");
  let spawnError;
  let started = false;
  const deadline = performance.now() + 5000;
  do {
    const state = await probe();
    if (state === "ready") return;
    if (state === "occupied") {
      throw new Error("A porta local 8787 já está sendo usada. Feche o serviço nessa porta ou atualize a sinalização do DStream e tente de novo.");
    }
    if (state === "offline" && !started) {
      started = true;
      const child = spawn(executable, ["--managed-local"], {
        detached: true, windowsHide: true, stdio: "ignore",
      });
      child.once("error", (error) => { spawnError = error; });
      child.unref();
    }
    if (spawnError?.code === "ENOENT") {
      throw new Error("O serviço de sinalização está ausente. Reinstale o DStream ou execute o build completo.");
    }
    if (spawnError) {
      throw new Error("O Windows não conseguiu abrir o serviço local de sinalização.");
    }
    await delay(120);
  } while (performance.now() < deadline);

  throw new Error("O serviço local de sinalização não respondeu na porta 8787. Verifique se ela está disponível e tente novamente.");
}

function registerSignalingHandler(window, appPage) {
  let starting;
  ipcMain.handle("signaling:ensure-local", (event) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== appPage) {
      throw new Error("A origem não tem autorização para iniciar a sinalização.");
    }
    starting ??= startLocalService().finally(() => { starting = undefined; });
    return starting;
  });
}

module.exports = { registerSignalingHandler };
