"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow, clipboard, dialog, shell, Menu, screen } = require("electron");
const { LocalRuntime, INTEGRATION_TEMPLATE, publicIntegrationIds } = require("./runtime.cjs");
const { createGateway } = require("./gateway.cjs");

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

// A stable origin preserves the refresh cookie and local session between launches.
const frontendPort = 34180;
const isMac = process.platform === "darwin";
let runtime;
let gateway;
let quitting = false;

const SPLASH = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Viralo</title>
<style>
  html,body{height:100%;margin:0}
  body{background:#0c0b10;color:#fff;font:15px system-ui,sans-serif;display:grid;place-content:center;justify-items:center;gap:18px;user-select:none;cursor:default}
  h1{font-size:22px;font-weight:600;margin:0}
  p{margin:0;color:#a3a0ad}
  i{width:26px;height:26px;border-radius:50%;border:3px solid #2a2833;border-top-color:#f84778;animation:s .8s linear infinite}
  @keyframes s{to{transform:rotate(360deg)}}
  @media (prefers-reduced-motion:reduce){i{animation:none}}
</style><body><h1>Viralo</h1><i></i><p id="status">Starting…</p></body>`;

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; }
}

async function launch() {
  const stateDir = path.join(app.getPath("userData"), "local");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const settingsFile = path.join(stateDir, "preferences.json");
  const windowFile = path.join(stateDir, "window.json");
  const firstRun = !fs.existsSync(settingsFile);
  const prefs = readJson(settingsFile);
  const frontend = app.isPackaged ? path.join(process.resourcesPath, "frontend") : path.resolve(__dirname, "../frontend/dist");
  const projectRoot = app.isPackaged ? path.join(process.resourcesPath, "source") : path.resolve(__dirname, "..");

  // Reopen where the user left the window, unless that monitor is gone.
  const saved = readJson(windowFile);
  const onScreen = Number.isInteger(saved.x) && Number.isInteger(saved.y) && screen.getAllDisplays().some(({ workArea: a }) =>
    saved.x >= a.x && saved.y >= a.y && saved.x < a.x + a.width && saved.y < a.y + a.height);
  const window = new BrowserWindow({
    width: saved.width || 1280, height: saved.height || 850, minWidth: 900, minHeight: 620,
    ...(onScreen ? { x: saved.x, y: saved.y } : {}),
    title: "Viralo",
    icon: path.join(__dirname, "icon.png"),
    show: false,
    backgroundColor: "#0c0b10",
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  if (saved.maximized) window.maximize();
  window.once("ready-to-show", () => window.show());
  window.on("close", () => {
    try { fs.writeFileSync(windowFile, JSON.stringify({ ...window.getNormalBounds(), maximized: window.isMaximized() })); } catch { /* cosmetic only */ }
  });
  let booting = true;
  window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(SPLASH)}`);
  const status = message => {
    if (booting) window.webContents.executeJavaScript(`document.getElementById("status").textContent = ${JSON.stringify(message)}`).catch(() => {});
  };
  app.on("second-instance", () => {
    if (window.isMinimized()) window.restore();
    window.show(); window.focus();
  });

  const pickModel = (key, title, name, extension) => async () => {
    const selected = await dialog.showOpenDialog(window, { title, properties: ["openFile"], filters: [{ name, extensions: [extension] }] });
    if (selected.canceled) return false;
    prefs[key] = selected.filePaths[0];
    fs.writeFileSync(settingsFile, JSON.stringify(prefs, null, 2), { mode: 0o600 });
    return true;
  };
  const pickChatModel = pickModel("modelPath", "Select a local GGUF model", "GGUF model", "gguf");
  const pickSpeechModel = pickModel("whisperPath", "Select a whisper.cpp ggml speech model", "Whisper model", "bin");
  const restartAfter = pick => async () => { if (await pick()) { app.relaunch(); app.quit(); } };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: "appMenu" }] : []),
    { label: "File", submenu: [
      { label: "Change Local AI Model…", click: restartAfter(pickChatModel) },
      { label: "Change Local Speech Model…", click: restartAfter(pickSpeechModel) },
      { label: "Integration Credentials…", click: () => {
        // A plain text file opens in the default editor on every platform.
        const file = path.join(stateDir, "integrations.txt");
        if (!fs.existsSync(file)) fs.writeFileSync(file, INTEGRATION_TEMPLATE, { mode: 0o600 });
        shell.openPath(file);
      } },
      { type: "separator" },
      { label: "Open Logs Folder", click: () => shell.openPath(path.join(stateDir, "logs")) },
      { type: "separator" },
      { role: isMac ? "close" : "quit" },
    ] },
    { role: "editMenu" },
    { label: "View", submenu: [
      { role: "reload" },
      ...(app.isPackaged ? [] : [{ role: "toggleDevTools" }]),
      { type: "separator" },
      { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
      { type: "separator" },
      { role: "togglefullscreen" },
    ] },
    { role: "windowMenu" },
    { role: "help", submenu: [
      { label: "Viralo on GitHub", click: () => shell.openExternal("https://github.com/sammyview80/viralo") },
      ...(isMac ? [] : [{ role: "about" }]),
    ] },
  ]));

  // Electron has no right-click menu of its own.
  window.webContents.on("context-menu", (_event, params) => {
    const items = [
      ...params.dictionarySuggestions.map(word => ({ label: word, click: () => window.webContents.replaceMisspelling(word) })),
      ...(params.dictionarySuggestions.length ? [{ type: "separator" }] : []),
      ...(params.linkURL ? [{ label: "Copy Link", click: () => clipboard.writeText(params.linkURL) }] : []),
      ...(params.isEditable ? [{ role: "cut" }, { role: "copy" }, { role: "paste" }, { type: "separator" }, { role: "selectAll" }]
        : params.selectionText ? [{ role: "copy" }] : []),
    ];
    if (items.length) Menu.buildFromTemplate(items).popup({ window });
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  // The app never leaves its window: provider sign-in (and any other site) opens in the system browser,
  // which is also what OAuth providers require of desktop apps. The gateway hands the redirect back.
  let oauthPendingUntil = 0;
  window.webContents.on("will-navigate", (event, url) => {
    if (url.startsWith(`http://127.0.0.1:${frontendPort}/`) || url.startsWith("data:text/html")) return;
    event.preventDefault();
    if (/^https:\/\//.test(url)) {
      oauthPendingUntil = Date.now() + 10 * 60 * 1000;
      shell.openExternal(url);
    }
  });
  const onOAuthCallback = target => {
    // Only while a sign-in we started is outstanding, so no other local page can steer the window.
    if (Date.now() > oauthPendingUntil) return false;
    oauthPendingUntil = 0;
    window.loadURL(`http://127.0.0.1:${frontendPort}${target}`).catch(() => {});
    if (window.isMinimized()) window.restore();
    window.show(); window.focus();
    return true;
  };

  // First run: the user's GGUF file is optional. Other local features still work without AI.
  if (firstRun) {
    const { response } = await dialog.showMessageBox(window, {
      type: "question", title: "Welcome to Viralo", message: "Choose a local AI model?",
      detail: "AI features run on this computer with a GGUF chat model that you provide. You can also add one later from the File menu.",
      buttons: ["Choose Model…", "Not Now"], defaultId: 0, cancelId: 1,
    });
    if (response !== 0 || !await pickChatModel()) fs.writeFileSync(settingsFile, JSON.stringify(prefs, null, 2), { mode: 0o600 });
  }

  if (!fs.existsSync(path.join(frontend, "index.html"))) {
    throw new Error("Built frontend missing. Run `npm ci && npm run build` in frontend/ first.");
  }
  runtime = new LocalRuntime({ projectRoot, resources: process.resourcesPath, stateDir,
    packaged: app.isPackaged, modelPath: prefs.modelPath || "", whisperPath: prefs.whisperPath || "" });
  runtime.on("status", status);
  runtime.on("fatal", error => {
    if (quitting) return;
    dialog.showErrorBox("Viralo local service stopped", error.message);
    app.quit();
  });
  const ports = await runtime.start(frontendPort);
  gateway = createGateway(frontend, ports, { onOAuthCallback, clientEnv: publicIntegrationIds(runtime.env) });
  await new Promise((resolve, reject) => {
    gateway.once("error", reject);
    gateway.listen(frontendPort, "127.0.0.1", resolve);
  });
  booting = false;
  try {
    await window.loadURL(`http://127.0.0.1:${frontendPort}/`);
  } catch (error) {
    // React may redirect to /login while Electron is awaiting the initial navigation.
    if (!/^ERR_ABORTED \(-3\) loading /.test(error.message)) throw error;
  }
}

if (gotLock) app.whenReady().then(() => launch().catch(error => {
  if (quitting) return;
  dialog.showErrorBox("Viralo Desktop startup failed", `${error.message}\n\nLogs: ${path.join(app.getPath("userData"), "local/logs")}`);
  app.quit();
}));

app.on("before-quit", event => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  // The window goes away at once; services finish shutting down behind it.
  for (const window of BrowserWindow.getAllWindows()) window.hide();
  (async () => {
    if (gateway) await new Promise(resolve => { gateway.close(resolve); gateway.closeAllConnections(); });
    if (runtime) await runtime.stop();
  })().finally(() => app.quit());
});
app.on("window-all-closed", () => app.quit());
