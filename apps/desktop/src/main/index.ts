import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, safeStorage, session, shell } from "electron";
import electronUpdater from "electron-updater";
import { DaemonConnectionInfoSchema, type DaemonConnectionInfo } from "@acp/shared";
import { buildDynamicCsp } from "./csp.js";
import { ensureDaemonRunning, stopDaemon, type ConnectionStore } from "./daemon-launcher.js";
import { resolveDialogDefaultPath } from "./dialog-path.js";
import { githubLink } from "./external-link.js";
import { loginShellPath } from "./login-path.js";
import { buildObsidianOpenUrl, resolveAllowedLocalFile } from "./open-local.js";
import { persistentSidecar, removeOldSidecars } from "./sidecar.js";
import { APP_ID } from "./app-id.js";
import { createNotifications } from "./notifications.js";
import { createElectronEngine, createFeedEngine, createUpdater, FEED_URL, loopbackFeed, waitForWritable } from "./updater.js";
import { userDataDir } from "./user-data.js";
import { openDirectoryInVsCode, openFileInVsCode } from "./vscode.js";
import { windowChrome } from "./window-options.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");
// A packaged app carries the daemon, its Node runtime and the default config in resources/sidecar.
const packedSidecar = path.join(process.resourcesPath, "sidecar");
// Before anything reads it: the folder is not named after the product.
if (app.isPackaged) {
  app.setPath("userData", userDataDir(app.getPath("appData")));
  // Without it Windows does not know that the window belongs to the installed shortcut.
  app.setAppUserModelId(APP_ID);
}
const sidecarDir = app.isPackaged
  ? persistentSidecar(packedSidecar, app.getPath("userData"), app.getVersion())
  : packedSidecar;
const dataDir = app.isPackaged
  ? path.join(app.getPath("userData"), "data")
  : (process.env.ACP_DATA_DIR ?? path.join(repoRoot, "data"));
const daemonEntry = app.isPackaged
  ? path.join(sidecarDir, "daemon/dist/index.js")
  : path.join(repoRoot, "apps/daemon/dist/index.js");
if (app.isPackaged) {
  // The daemon inherits these.
  process.env.ACP_NODE_BIN = path.join(sidecarDir, process.platform === "win32" ? "node.exe" : "node");
  process.env.ACP_DEFAULTS_DIR = path.join(sidecarDir, "config");
  process.env.ACP_CONFIG_DIR = path.join(app.getPath("userData"), "config");
  // The daemon is started from the parent of the data directory, which must exist by then.
  fs.mkdirSync(dataDir, { recursive: true });
}

// The daemon outlives this app, so its token must survive a restart. Encrypted by the OS for this user.
const connectionFile = path.join(dataDir, "desktop-connection.bin");
let isTokenSaved = true;
const connectionStore: ConnectionStore = {
  load() {
    try {
      return DaemonConnectionInfoSchema.parse(JSON.parse(safeStorage.decryptString(fs.readFileSync(connectionFile))));
    } catch {
      return null;
    }
  },
  save(info) {
    // Without a keyring, Linux "encrypts" with a fixed password.
    const isPlain = process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text";
    if (isPlain || !safeStorage.isEncryptionAvailable()) {
      console.warn("[acp-desktop] no OS encryption: the daemon is stopped when this app closes");
      isTokenSaved = false;
      return;
    }
    fs.writeFileSync(connectionFile, safeStorage.encryptString(JSON.stringify(info)), { mode: 0o600 });
  }
};

async function stopDaemonAndQuit(connection: DaemonConnectionInfo) {
  try {
    const { stopped, status } = await stopDaemon(connection);
    if (stopped) return app.exit();
    await dialog.showMessageBox(status === 409
      ? { type: "info", message: "Tasks or terminals are still open",
          detail: "The background service was not stopped. Wait for the tasks to finish or stop them, close open terminals, then try again." }
      : { type: "warning", message: "The background service was not stopped",
          detail: status === null ? "It is running but did not answer in time. Try again."
            : status === 404 ? `It is from an older version that has no stop command. When its tasks are finished, end the process with PID ${connection.pid}, then start the app again.`
            : `It answered with status ${status}.` });
  } catch (err: unknown) {
    dialog.showErrorBox("The background service could not be stopped", err instanceof Error ? err.message : String(err));
  }
}

/** Without a saved token no later start of the app could reach the daemon, and it would lock out the next one. */
async function closeWithDaemon(win: BrowserWindow, connection: DaemonConnectionInfo) {
  const result = await stopDaemon(connection).catch(() => null);
  if (!result?.stopped) {
    const { response } = await dialog.showMessageBox(win, { type: "warning", message: "Tasks or terminals may still be open",
      detail: "This system has no keyring, so the app cannot connect to its background service again after you close it. " +
        `If you quit anyway, end the process with PID ${connection.pid} before you start the app again.`,
      buttons: ["Keep Open", "Quit Anyway"], defaultId: 0, cancelId: 0 });
    if (response === 0) return;
  }
  // Not quit(): that would close the window and end up here again.
  app.exit();
}

/** Electron's default menu plus one item. */
function buildMenu(connection: DaemonConnectionInfo): Menu {
  const isMac = process.platform === "darwin";
  return Menu.buildFromTemplate([
    ...(isMac ? [{ role: "appMenu" as const }] : []),
    { label: "File", submenu: [
      { label: "Stop Background Service && Quit", click: () => void stopDaemonAndQuit(connection) },
      { role: isMac ? "close" : "quit" }
    ] },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" }
  ]);
}

function setUpNotifications(win: BrowserWindow) {
  // Windows Action Center can deliver clicks after the toast closes.
  const active = new Set<Notification>();
  const notifications = createNotifications({
    adapter: {
      isSupported: () => Notification.isSupported(),
      show(content, onClick) {
        const notification = new Notification(content);
        if (active.size >= 50) {
          const oldest = active.values().next().value;
          if (oldest) active.delete(oldest);
        }
        active.add(notification);
        notification.once("click", () => {
          active.delete(notification);
          onClick();
        });
        notification.once("failed", () => active.delete(notification));
        notification.show();
      }
    },
    prefsFile: path.join(app.getPath("userData"), "notification-prefs.json"),
    isFocused: () => !win.isDestroyed() && win.isFocused() && !win.isMinimized(),
    onClick(target) {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send("acp:notifications:navigate", target);
    }
  });

  ipcMain.handle("acp:notifications:notify", (_evt, input: unknown) => notifications.notify(input));
  ipcMain.handle("acp:notifications:test", () => notifications.test());
  ipcMain.handle("acp:notifications:get-prefs", () => notifications.getPrefs());
  ipcMain.handle("acp:notifications:set-prefs", (_evt, prefs: unknown) => notifications.setPrefs(prefs));
}

/** Its own window is the only one that hears about updates. */
function setUpUpdates(win: BrowserWindow, connection: DaemonConnectionInfo) {
  const testFeed = loopbackFeed(process.env.ACP_UPDATE_FEED_URL);
  // macOS refuses an update of an app without a certificate, and only an AppImage can replace itself on Linux.
  const isManual = process.platform === "darwin" || (process.platform === "linux" && app.isPackaged && !process.env.APPIMAGE);
  const updater = createUpdater({
    engine: isManual
      ? createFeedEngine(testFeed ?? FEED_URL, process.platform === "darwin" ? "latest-mac.yml" : "latest-linux.yml", app.getVersion())
      : createElectronEngine(electronUpdater.autoUpdater, testFeed,
        { appImage: process.env.APPIMAGE, resourcesPath: process.resourcesPath, env: process.env }),
    currentVersion: app.getVersion(),
    prefsFile: path.join(app.getPath("userData"), "update-prefs.json"),
    isPackaged: app.isPackaged,
    stopService: () => stopDaemon(connection),
    // The installer gives up while the service's Node cannot be written (installer/check-daemon.nsh).
    waitForRelease: async () => {
      if (process.platform === "win32" && app.isPackaged) await waitForWritable(path.join(sidecarDir, "node.exe"), 10_000);
    },
    openExternal: (url) => shell.openExternal(url),
    publish: (state) => {
      if (!win.isDestroyed()) win.webContents.send("acp:update:state", state);
    }
  });
  ipcMain.handle("acp:update:get-state", () => updater.getState());
  ipcMain.handle("acp:update:check", () => updater.check(true));
  ipcMain.handle("acp:update:download", () => updater.download());
  ipcMain.handle("acp:update:install", () => updater.install());
  ipcMain.handle("acp:update:dismiss", () => updater.dismiss());
  // No address comes from the window: the updater builds the one it opens.
  ipcMain.handle("acp:update:open-release", () => updater.openRelease());
  ipcMain.handle("acp:update:set-auto-check", (_evt, on: unknown) => updater.setAutoCheck(on === true));
  updater.start();
}

async function boot() {
  let isPathUnknown = false;
  const runtime = await ensureDaemonRunning(dataDir, daemonEntry, connectionStore, undefined, app.getVersion(), async () => {
    const loginPath = await loginShellPath(process.platform, process.env);
    // Windows gives a desktop app the user's PATH.
    isPathUnknown = loginPath === null && process.platform !== "win32";
    return loginPath;
  });
  if (app.isPackaged && !runtime.outdated) removeOldSidecars(app.getPath("userData"), app.getVersion());
  Menu.setApplicationMenu(buildMenu(runtime));
  // An environment variable must not point the packaged app, and its token, at another page.
  const devUrl = app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL;
  const csp = buildDynamicCsp(runtime.port, devUrl);

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [csp]
      }
    });
  });

  ipcMain.handle("acp:get-daemon-connection", () => ({
    baseUrl: `http://127.0.0.1:${runtime.port}`,
    wsUrl: `ws://127.0.0.1:${runtime.port}/ws?token=${encodeURIComponent(runtime.token)}`,
    token: runtime.token,
    outdated: runtime.outdated
  }));

  let lastSelectedFolder: string | undefined;
  ipcMain.handle("acp:select-folder", async (_evt, requestedPath?: unknown, fallbackPath?: unknown) => {
    const defaultPath = resolveDialogDefaultPath(requestedPath, lastSelectedFolder, fallbackPath);
    const options: Electron.OpenDialogOptions = defaultPath
      ? { properties: ["openDirectory"], defaultPath }
      : { properties: ["openDirectory"] };
    const res = await dialog.showOpenDialog(options);
    const chosen = res.canceled ? null : (res.filePaths[0] ?? null);
    if (chosen !== null) lastSelectedFolder = chosen;
    return chosen;
  });

  ipcMain.handle("acp:select-skill-file", async () => {
    const res = await dialog.showOpenDialog({ properties: ["openFile"], filters: [{ name: "Markdown", extensions: ["md"] }] });
    const file = res.canceled ? undefined : res.filePaths[0];
    if (!file) return null;
    // A typed name gets past the filter.
    if (path.extname(file).toLowerCase() === ".md") return file;
    await dialog.showMessageBox({ type: "info", message: "Choose a file that ends in .md" });
    return null;
  });

  ipcMain.handle("acp:open-in-vscode", (_evt, targetPath: string) => {
    openDirectoryInVsCode(targetPath);
  });

  const fetchAllowedRoots = async (): Promise<{ allRoots: string[]; vaultRoot: string | null }> => {
    const headers = { Authorization: `Bearer ${runtime.token}` };
    const [wsRes, vaultRes] = await Promise.all([
      fetch(`http://127.0.0.1:${runtime.port}/api/workspaces`, { headers }),
      fetch(`http://127.0.0.1:${runtime.port}/api/vault/config`, { headers })
    ]);
    const allRoots: string[] = [];
    let vaultRoot: string | null = null;
    if (wsRes.ok) {
      const data = await wsRes.json() as { workspaces?: { rootPath?: string; attachedFolders?: { path?: string }[] }[] };
      for (const ws of data.workspaces ?? []) {
        if (typeof ws.rootPath === "string" && ws.rootPath) allRoots.push(ws.rootPath);
        for (const folder of ws.attachedFolders ?? []) {
          if (typeof folder.path === "string" && folder.path) allRoots.push(folder.path);
        }
      }
    }
    if (vaultRes.ok) {
      const data = await vaultRes.json() as { config?: { rootPath?: string | null } };
      if (typeof data.config?.rootPath === "string" && data.config.rootPath) {
        vaultRoot = data.config.rootPath;
        allRoots.push(vaultRoot);
      }
    }
    return { allRoots, vaultRoot };
  };

  ipcMain.handle("acp:open-file-in-vscode", async (_evt, targetPath: unknown, opts?: unknown) => {
    const { allRoots } = await fetchAllowedRoots();
    const realFile = resolveAllowedLocalFile(targetPath, allRoots);
    const raw = (opts && typeof opts === "object") ? opts as { line?: unknown; column?: unknown } : {};
    const parsedOpts: { line?: number; column?: number } = {};
    if (raw.line !== undefined) {
      if (typeof raw.line !== "number") throw new Error("Invalid line number");
      parsedOpts.line = raw.line;
    }
    if (raw.column !== undefined) {
      if (typeof raw.column !== "number") throw new Error("Invalid column number");
      parsedOpts.column = raw.column;
    }
    return openFileInVsCode(realFile, parsedOpts);
  });

  ipcMain.handle("acp:open-in-obsidian", async (_evt, targetPath: unknown) => {
    const { vaultRoot } = await fetchAllowedRoots();
    const realFile = resolveAllowedLocalFile(targetPath, vaultRoot ? [vaultRoot] : []);
    await shell.openExternal(buildObsidianOpenUrl(realFile));
  });

  ipcMain.handle("acp:open-on-github", (_evt, url: unknown) => shell.openExternal(githubLink(url)));

  // The menu bar is hidden on Windows and Linux, so the app offers this itself.
  ipcMain.handle("acp:stop-and-quit", () => stopDaemonAndQuit(runtime));

  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    backgroundColor: "#0A0A0A",
    ...windowChrome(process.platform),
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  });

  // The preload bridge hands out the daemon token, so the window stays on the app page. A reload is still allowed.
  win.webContents.on("will-navigate", (event, url) => {
    if (url !== win.webContents.getURL()) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.on("close", (event) => {
    if (isTokenSaved) return;
    event.preventDefault();
    void closeWithDaemon(win, runtime);
  });

  setUpUpdates(win, runtime);
  setUpNotifications(win);

  if (devUrl) {
    await win.loadURL(devUrl);
  } else {
    await win.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
  // The AppImage launcher adds this switch where the system forbids the namespaces the sandbox needs.
  if (app.commandLine.hasSwitch("no-sandbox")) {
    void dialog.showMessageBox(win, { type: "warning", title: "Sandbox is off", message: "The app runs without Chromium's sandbox",
      detail: "This system does not allow the sandbox, or the app was started with --no-sandbox. Everything works, but a flaw in the " +
        "app's window would not be contained. To turn the sandbox on, allow unprivileged user namespaces and start the app without that option." });
  }
  if (isPathUnknown) {
    void dialog.showMessageBox(win, { type: "warning", message: "The PATH of your login shell could not be read",
      detail: "Your shell profile failed or took too long. Coding CLIs outside the system PATH may not be found. " +
        "Fix the profile, open Settings, choose Stop background service and quit, then start the app again." });
  }
}

app.whenReady().then(boot).catch((err: unknown) => {
  dialog.showErrorBox("Quiver cannot start", err instanceof Error ? err.message : String(err));
  app.quit();
});
app.on("window-all-closed", () => {
  // Closing desktop window leaves detached sidecar daemon running on purpose, unless its token could not be saved.
  app.quit();
});
