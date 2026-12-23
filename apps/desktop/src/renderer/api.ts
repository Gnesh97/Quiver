import type { Event, Task, TaskRun, Workspace } from "@acp/shared";

export interface DaemonConnection {
  baseUrl: string;
  wsUrl: string;
  token: string;
}

declare global {
  interface Window {
    acpBridge: {
      getDaemonConnection(): Promise<DaemonConnection>;
      selectFolder(): Promise<string | null>;
    };
  }
}

async function req<T>(conn: DaemonConnection, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${conn.baseUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
      ...(init?.headers ?? {})
    }
  });
  if (!res.ok) throw new Error(await res.text());
  return (await res.json()) as T;
}

export const daemonApi = {
  listWorkspaces: (c: DaemonConnection) => req<{ workspaces: Workspace[] }>(c, "/api/workspaces"),
  createWorkspace: (c: DaemonConnection, body: { name: string; rootPath: string; mainBranch?: string }) =>
    req<Workspace>(c, "/api/workspaces", { method: "POST", body: JSON.stringify(body) }),
  listTasks: (c: DaemonConnection) => req<{ tasks: Task[] }>(c, "/api/tasks"),
  createTask: (c: DaemonConnection, body: { workspaceId: string; prompt: string }) =>
    req<{ task: Task; run: TaskRun }>(c, "/api/tasks", { method: "POST", body: JSON.stringify(body) }),
  getTaskDetail: (c: DaemonConnection, taskId: string) =>
    req<{ task: Task; runs: TaskRun[]; events: Event[]; diff: string }>(c, `/api/tasks/${taskId}`),
  stopTask: (c: DaemonConnection, taskId: string) =>
    req<{ ok: boolean }>(c, `/api/tasks/${taskId}/stop`, { method: "POST" }),
  getRunLogs: (c: DaemonConnection, runId: string) =>
    req<{ runId: string; entries: Array<{ ts: string; stream: string; line: string }> }>(c, `/api/runs/${runId}/logs`)
};
