import { contextBridge, ipcRenderer } from "electron";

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
  notify: (input: { title: string; body: string }) => ipcRenderer.invoke("acp:notify", input) as Promise<void>
});
