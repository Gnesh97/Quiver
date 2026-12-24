import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, safeStorage, session } from "electron";
import { DaemonConnectionInfoSchema, type DaemonConnectionInfo } from "@acp/shared";
import { buildDynamicCsp } from "./csp.js";
import { ensureDaemonRunning, stopDaemon, type ConnectionStore } from "./daemon-launcher.js";
import { loginShellPath } from "./login-path.js";
import { openDirectoryInVsCode } from "./vscode.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");
// A packaged app carries the daemon, its Node runtime and the default config in resources/sidecar.
const sidecarDir = path.join(process.resourcesPath, "sidecar");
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
      console.warn("[acp-desktop] no OS encryption: stop the daemon before starting this app again");
      return;
    }
    fs.writeFileSync(connectionFile, safeStorage.encryptString(JSON.stringify(info)), { mode: 0o600 });
  }
};

async function stopDaemonAndQuit(connection: DaemonConnectionInfo) {
  try {
    const { stopped, status } = await stopDaemon(connection);
    if (stopped) return app.quit();
    await dialog.showMessageBox(status === 409
      ? { type: "info", message: "Tasks or terminals are still open",
          detail: "The daemon was not stopped. Wait for the tasks to finish or stop them, close open terminals, then try again." }
      : { type: "warning", message: "The daemon was not stopped",
          detail: status === null ? "It is running but did not answer in time. Try again." : `It answered with status ${status}.` });
  } catch (err: unknown) {
    dialog.showErrorBox("The daemon could not be stopped", err instanceof Error ? err.message : String(err));
  }
}

/** Electron's default menu plus one item. */
function buildMenu(connection: DaemonConnectionInfo): Menu {
  const isMac = process.platform === "darwin";
  return Menu.buildFromTemplate([
    ...(isMac ? [{ role: "appMenu" as const }] : []),
    { label: "File", submenu: [
      { label: "Stop Daemon && Quit", click: () => void stopDaemonAndQuit(connection) },
      { role: isMac ? "close" : "quit" }
    ] },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" }
  ]);
}

async function boot() {
  let isPathUnknown = false;
  const runtime = await ensureDaemonRunning(dataDir, daemonEntry, connectionStore, undefined, app.getVersion(), async () => {
    const loginPath = await loginShellPath(process.platform, process.env);
    // Windows gives a desktop app the user's PATH.
    isPathUnknown = loginPath === null && process.platform !== "win32";
    return loginPath;
  });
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

  ipcMain.handle("acp:select-folder", async () => {
    const res = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  ipcMain.handle("acp:open-in-vscode", (_evt, targetPath: string) => {
    openDirectoryInVsCode(targetPath);
  });

  ipcMain.handle("acp:notify", (_evt, input: { title: string; body: string }) => {
    if (!input || typeof input.title !== "string" || typeof input.body !== "string") {
      throw new Error("Invalid notification input");
    }
    if (Notification.isSupported()) new Notification({ title: input.title, body: input.body }).show();
  });

  const win = new BrowserWindow({
    width: 1280,
    height: 820,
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

  if (devUrl) {
    await win.loadURL(devUrl);
  } else {
    await win.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
  if (isPathUnknown) {
    void dialog.showMessageBox(win, { type: "warning", message: "The PATH of your login shell could not be read",
      detail: "Your shell profile failed or took too long. Coding CLIs outside the system PATH may not be found. " +
        "Fix the profile, choose File > Stop Daemon & Quit, then start the app again." });
  }
}

app.whenReady().then(boot).catch((err: unknown) => {
  dialog.showErrorBox("gnsh-orchestrator cannot start", err instanceof Error ? err.message : String(err));
  app.quit();
});
app.on("window-all-closed", () => {
  // Closing desktop window leaves detached sidecar daemon running on purpose
  app.quit();
});
