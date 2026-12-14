const { app, dialog } = require("electron");
const { existsSync } = require("node:fs");
const { join } = require("node:path");

function configureUpdates(window, isBroadcasting) {
  if (!app.isPackaged || !existsSync(join(process.resourcesPath, "app-update.yml"))) return;

  const { autoUpdater } = require("electron-updater");
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;

  let busy = false;
  let downloadedVersion;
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
    let requested = manual;
    try {
      if (!downloadedVersion) {
        const update = await autoUpdater.checkForUpdates();
        if (window.isDestroyed()) return;
        if (!update?.isUpdateAvailable) {
          if (manual) await inform(`O DStream ${app.getVersion()} já está atualizado.`);
          return;
        }
        if (!manual && (!window.isVisible() || isBroadcasting())) return;

        const version = update.updateInfo.version;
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
      if (requested && !window.isDestroyed()) {
        await inform("Não foi possível completar a atualização. Tente novamente pelo ícone do DStream.");
      }
    } finally {
      if (!window.isDestroyed()) window.setProgressBar(-1);
      busy = false;
    }
  }

  return { check };
}

module.exports = { configureUpdates };
