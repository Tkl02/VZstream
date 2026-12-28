const { app, autoUpdater, BrowserWindow, ipcMain, Menu, net, protocol, session, Tray } = require("electron");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { registerCaptureHandlers } = require("./capture.cjs");
const { registerSignalingHandler } = require("./cloud-signaling.cjs");
const { configureUpdates } = require("./updates.cjs");

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

if (process.platform === "win32") {
  app.setAppUserModelId(app.isPackaged ? "app.dstream.desktop" : process.execPath);
}

const appPage = "app://dstream/";
const csp = "default-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-src 'none'";
protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: {
  standard: true, secure: true, supportFetchAPI: true,
} }]);

app.whenReady().then(async () => {
  protocol.handle("app", async ({ url }) => {
    const location = new URL(url);
    if (location.host !== "dstream") return new Response(null, { status: 404 });
    const pathname = location.pathname;
    if (pathname !== "/" && !/^\/assets\/[\w.-]+\.(?:js|css|svg|png|woff2)$/.test(pathname)) {
      return new Response(null, { status: 404 });
    }
    const asset = pathname === "/" ? "index.html" : pathname.slice(1);
    const reply = await net.fetch(pathToFileURL(join(app.getAppPath(), "dist", asset)).href);
    const headers = new Headers(reply.headers);
    headers.set("Content-Security-Policy", csp);
    return new Response(reply.body, { status: reply.status, headers });
  });

  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const appPermission = permission === "clipboard-sanitized-write" ||
      (permission === "fullscreen" && details.isMainFrame === true);
    callback(appPermission && details.requestingUrl === appPage);
  });

  Menu.setApplicationMenu(null);
  const icon = join(__dirname, "icon.ico");

  const window = new BrowserWindow({
    title: "DStream",
    width: 1240, height: 830, minWidth: 580, minHeight: 570,
    backgroundColor: "#101511",
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#101511", symbolColor: "#eef3e9", height: 74 },
    icon,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  const isBroadcasting = registerCaptureHandlers(window, appPage);
  registerSignalingHandler(window, appPage, isBroadcasting);
  const updates = process.platform === "win32" ? configureUpdates(window, isBroadcasting) : undefined;
  ipcMain.on("updates:check", (event) => {
    if (window.isDestroyed() || event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== appPage) return;
    void updates?.check(true);
  });
  const showWindow = () => {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  };
  app.on("second-instance", showWindow);

  if (process.platform === "win32") {
    const tray = new Tray(icon);
    tray.setToolTip("DStream");
    tray.on("click", showWindow);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Abrir DStream", click: showWindow },
      { label: "Verificar atualizações…", enabled: Boolean(updates), click: () => {
        showWindow();
        void updates?.check(true);
      } },
      { type: "separator" },
      { label: "Sair do DStream", role: "quit" },
    ]));

    let quitting = false;
    const markQuitting = () => { quitting = true; };
    app.on("before-quit", markQuitting);
    autoUpdater.on("before-quit-for-update", markQuitting);
    app.once("will-quit", () => tray.destroy());
    window.on("close", (event) => {
      if (quitting) return;
      event.preventDefault();
      window.hide();
    });
  }

  await window.loadURL(appPage);
  void updates?.check();
}).catch((error) => {
  console.error("Falha ao iniciar o DStream:", error);
  app.exit(1);
});

app.on("window-all-closed", () => app.quit());
