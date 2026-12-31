import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { NotificationPrefs, NotificationRequest, NotificationTarget } from "@acp/shared" with { "resolution-mode": "import" };
import type { UpdateState } from "../main/update-state.js" with { "resolution-mode": "import" };

contextBridge.exposeInMainWorld("acpBridge", {
  platform: process.platform,
  pathForFile: (file: File) => webUtils.getPathForFile(file),
  stopServiceAndQuit: () => ipcRenderer.invoke("acp:stop-and-quit") as Promise<void>,
  getDaemonConnection: () =>
    ipcRenderer.invoke("acp:get-daemon-connection") as Promise<{
      baseUrl: string;
      wsUrl: string;
      token: string;
      outdated: boolean;
    }>,
  selectFolder: (defaultPath?: string, fallbackPath?: string) => ipcRenderer.invoke("acp:select-folder", defaultPath, fallbackPath) as Promise<string | null>,
  selectSkillFile: () => ipcRenderer.invoke("acp:select-skill-file") as Promise<string | null>,
  openInVsCode: (targetPath: string) => ipcRenderer.invoke("acp:open-in-vscode", targetPath) as Promise<void>,
  openFileInVsCode: (filePath: string, opts?: { line?: number; column?: number }) =>
    ipcRenderer.invoke("acp:open-file-in-vscode", filePath, opts) as Promise<void>,
  openInObsidian: (filePath: string) => ipcRenderer.invoke("acp:open-in-obsidian", filePath) as Promise<void>,
  openOnGithub: (url: string) => ipcRenderer.invoke("acp:open-on-github", url) as Promise<void>,
  notifications: {
    notify: (input: NotificationRequest) => ipcRenderer.invoke("acp:notifications:notify", input) as Promise<void>,
    test: () => ipcRenderer.invoke("acp:notifications:test") as Promise<void>,
    getPrefs: () => ipcRenderer.invoke("acp:notifications:get-prefs") as Promise<NotificationPrefs>,
    setPrefs: (prefs: NotificationPrefs) => ipcRenderer.invoke("acp:notifications:set-prefs", prefs) as Promise<NotificationPrefs>,
    onNavigate: (listener: (target: NotificationTarget) => void) => {
      const handler = (_evt: unknown, target: NotificationTarget) => listener(target);
      ipcRenderer.on("acp:notifications:navigate", handler);
      return () => { ipcRenderer.removeListener("acp:notifications:navigate", handler); };
    }
  },
  update: {
    getState: () => ipcRenderer.invoke("acp:update:get-state") as Promise<UpdateState>,
    check: () => ipcRenderer.invoke("acp:update:check") as Promise<void>,
    download: () => ipcRenderer.invoke("acp:update:download") as Promise<void>,
    install: () => ipcRenderer.invoke("acp:update:install") as Promise<void>,
    dismiss: () => ipcRenderer.invoke("acp:update:dismiss") as Promise<void>,
    openRelease: () => ipcRenderer.invoke("acp:update:open-release") as Promise<void>,
    setAutoCheck: (on: boolean) => ipcRenderer.invoke("acp:update:set-auto-check", on) as Promise<void>,
    /** Returns how to stop listening. */
    onState: (listener: (state: UpdateState) => void) => {
      const handler = (_evt: unknown, state: UpdateState) => listener(state);
      ipcRenderer.on("acp:update:state", handler);
      return () => { ipcRenderer.removeListener("acp:update:state", handler); };
    }
  }
});
