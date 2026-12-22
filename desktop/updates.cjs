const { app, dialog } = require("electron");
const { existsSync } = require("node:fs");
const { join } = require("node:path");

function configureUpdates(window, isBroadcasting) {
  if (app.isPackaged && !existsSync(join(process.resourcesPath, "app-update.yml"))) return;

  const { autoUpdater } = require("electron-updater");
  if (!app.isPackaged) {
    // Use the same GitHub feed in development, but never download or install.
    autoUpdater.forceDevUpdateConfig = true;
    autoUpdater.setFeedURL(require("../package.json").build.publish);
  }
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;

  let busy = false;
  let downloadedVersion;
  let status = "checking";

  function publish() {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send("updates:status", { status, busy: busy || status === "checking", version: app.getVersion() });
    }
  }
  window.webContents.on("did-finish-load", publish);

  autoUpdater.on("error", (error) => {
    console.warn("Falha no atualizador:", error.code || error.name);
  });
  autoUpdater.on("download-progress", ({ percent }) => {
    if (!window.isDestroyed()) window.setProgressBar(percent / 100);
  });

  function inform(message) {
    return dialog.showMessageBox(window, { type: "info", title: "DStream", message });
  }

  function confirm(message, action) {
    return dialog.showMessageBox(window, {
      type: "question",
      title: "Atualização do DStream",
      message,
      buttons: [action, "Depois"],
      defaultId: 1,
      cancelId: 1,
    });
  }

  async function check(manual = false) {
    if (busy) return;
    busy = true;
    if (!downloadedVersion) status = "checking";
    publish();
    let requested = manual;
    try {
      if (!downloadedVersion) {
        const update = await autoUpdater.checkForUpdates();
        if (window.isDestroyed()) return;
        if (!update) throw new Error("Consulta de atualização indisponível.");
        status = update.isUpdateAvailable ? "available" : "current";
        publish();
        if (!update.isUpdateAvailable) {
          if (manual) await inform(`O DStream ${app.getVersion()} já está atualizado.`);
          return;
        }
        if (!manual && (!window.isVisible() || isBroadcasting())) return;

        const version = update.updateInfo.version;
        if (!app.isPackaged) {
          if (manual) await inform(`O DStream ${version} está disponível. No modo de desenvolvimento, você pode apenas consultar versões.`);
          return;
        }
        const { response } = await confirm(`O DStream ${version} está disponível.`, "Baixar atualização");
        if (response !== 0 || window.isDestroyed()) return;
        requested = true;
        window.setProgressBar(0);
        await autoUpdater.downloadUpdate();
        downloadedVersion = version;
        if (window.isDestroyed()) return;
        window.setProgressBar(-1);
      }

      if (isBroadcasting()) {
        if (requested) await inform("A atualização está pronta. Encerre a transmissão antes de instalar.");
        return;
      }
      if (!window.isVisible()) return;
      const { response } = await confirm(
        `O DStream será reiniciado para instalar a versão ${downloadedVersion}.`,
        "Instalar e reiniciar",
      );
      if (response !== 0 || window.isDestroyed()) return;
      if (isBroadcasting()) {
        await inform("Encerre a transmissão antes de instalar a atualização.");
        return;
      }
      autoUpdater.quitAndInstall();
    } catch {
      if (status === "checking") status = "unknown";
      if (requested && !window.isDestroyed()) {
        await inform("Não foi possível completar a atualização. Tente novamente em alguns instantes.");
      }
    } finally {
      if (!window.isDestroyed()) window.setProgressBar(-1);
      busy = false;
      publish();
    }
  }

  return { check };
}

module.exports = { configureUpdates };
