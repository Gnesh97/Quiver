import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("acpBridge", {
  getDaemonConnection: () =>
    ipcRenderer.invoke("acp:get-daemon-connection") as Promise<{
      baseUrl: string;
      wsUrl: string;
      token: string;
    }>,
  selectFolder: () => ipcRenderer.invoke("acp:select-folder") as Promise<string | null>
});
