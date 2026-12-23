import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Notification, session } from "electron";
import { buildDynamicCsp } from "./csp.js";
import { ensureDaemonRunning } from "./daemon-launcher.js";
import { openDirectoryInVsCode } from "./vscode.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");
const dataDir = process.env.ACP_DATA_DIR ?? path.join(repoRoot, "data");
const daemonEntry = path.join(repoRoot, "apps/daemon/dist/index.js");

async function boot() {
  const runtime = await ensureDaemonRunning(dataDir, daemonEntry);
  const devUrl = process.env.VITE_DEV_SERVER_URL;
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
    token: runtime.token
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

  if (devUrl) {
    await win.loadURL(devUrl);
  } else {
    await win.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
}

app.whenReady().then(boot);
app.on("window-all-closed", () => {
  // Closing desktop window leaves detached sidecar daemon running on purpose
  app.quit();
});
