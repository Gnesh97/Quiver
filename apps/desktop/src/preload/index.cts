import { contextBridge, ipcRenderer } from "electron";
import type { UpdateState } from "../main/update-state.js" with { "resolution-mode": "import" };

contextBridge.exposeInMainWorld("acpBridge", {
  platform: process.platform,
  stopServiceAndQuit: () => ipcRenderer.invoke("acp:stop-and-quit") as Promise<void>,
  getDaemonConnection: () =>
    ipcRenderer.invoke("acp:get-daemon-connection") as Promise<{
      baseUrl: string;
      wsUrl: string;
      token: string;
      outdated: boolean;
    }>,
  selectFolder: () => ipcRenderer.invoke("acp:select-folder") as Promise<string | null>,
  selectSkillFile: () => ipcRenderer.invoke("acp:select-skill-file") as Promise<string | null>,
  openInVsCode: (targetPath: string) => ipcRenderer.invoke("acp:open-in-vscode", targetPath) as Promise<void>,
  openOnGithub: (url: string) => ipcRenderer.invoke("acp:open-on-github", url) as Promise<void>,
  notify: (input: { title: string; body: string }) => ipcRenderer.invoke("acp:notify", input) as Promise<void>,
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
