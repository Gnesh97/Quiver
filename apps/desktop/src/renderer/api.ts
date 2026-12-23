import type { AcpProjectConfig, Artifact, CreateDiffCommentInput, CreateTaskInput, DiffComment, DryRunPreview, Event, InboxItem, InboxItemStatus, ProviderState, ResolveInboxInput, Task, TaskRun, Workspace } from "@acp/shared";
import type { LogLine } from "./lib/log-merge";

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
      openInVsCode(targetPath: string): Promise<void>;
      notify(input: { title: string; body: string }): Promise<void>;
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
  syncWorkspaceConfig: (c: DaemonConnection, workspaceId: string, allowBootstrapCommands?: boolean) =>
    req<{ workspace: Workspace; acpConfig: AcpProjectConfig | null }>(
      c,
      `/api/workspaces/${encodeURIComponent(workspaceId)}/sync-config`,
      {
        method: "POST",
        body: JSON.stringify(allowBootstrapCommands === undefined ? {} : { allowBootstrapCommands })
      }
    ),
  listTasks: (c: DaemonConnection) => req<{ tasks: Task[] }>(c, "/api/tasks"),
  listProviders: (c: DaemonConnection) => req<{ providers: ProviderState[] }>(c, "/api/providers"),
  runHealthCheck: (c: DaemonConnection) =>
    req<{ providers: ProviderState[] }>(c, "/api/providers/health-check", { method: "POST" }),
  resetCooldown: (c: DaemonConnection, id: string) =>
    req<{ provider: ProviderState }>(c, `/api/providers/${encodeURIComponent(id)}/reset-cooldown`, { method: "POST" }),
  previewDryRun: (c: DaemonConnection, body: CreateTaskInput) =>
    req<DryRunPreview>(c, "/api/tasks/dry-run", { method: "POST", body: JSON.stringify(body) }),
  createTask: (c: DaemonConnection, body: CreateTaskInput) =>
    req<{ task: Task; run: TaskRun }>(c, "/api/tasks", { method: "POST", body: JSON.stringify(body) }),
  getTaskDetail: (c: DaemonConnection, taskId: string) =>
    req<{ task: Task; runs: TaskRun[]; events: Event[]; diff: string; comments: DiffComment[]; artifacts: Artifact[]; inboxItems: InboxItem[] }>(c, `/api/tasks/${encodeURIComponent(taskId)}`),
  listInbox: (c: DaemonConnection, status?: InboxItemStatus) =>
    req<{ items: InboxItem[] }>(c, `/api/inbox${status ? `?status=${encodeURIComponent(status)}` : ""}`),
  resolveInboxItem: (c: DaemonConnection, id: string, decision: ResolveInboxInput["decision"], note?: string) =>
    req<{ item: InboxItem; task: Task }>(c, `/api/inbox/${encodeURIComponent(id)}/resolve`, {
      method: "POST", body: JSON.stringify({ decision, note })
    }),
  listTaskArtifacts: (c: DaemonConnection, taskId: string) =>
    req<{ artifacts: Artifact[] }>(c, `/api/tasks/${encodeURIComponent(taskId)}/artifacts`),
  verifyTask: (c: DaemonConnection, taskId: string) =>
    req<{ artifact: Artifact }>(c, `/api/tasks/${encodeURIComponent(taskId)}/verify`, { method: "POST" }),
  createDiffComment: (c: DaemonConnection, taskId: string, body: CreateDiffCommentInput) =>
    req<{ comment: DiffComment; run: TaskRun | null }>(c, `/api/tasks/${encodeURIComponent(taskId)}/comments`, {
      method: "POST",
      body: JSON.stringify(body)
    }),
  updateDiffComment: (c: DaemonConnection, taskId: string, commentId: string, status: "open" | "resolved") =>
    req<{ comment: DiffComment }>(
      c,
      `/api/tasks/${encodeURIComponent(taskId)}/comments/${encodeURIComponent(commentId)}`,
      { method: "PATCH", body: JSON.stringify({ status }) }
    ),
  stopTask: (c: DaemonConnection, taskId: string) =>
    req<{ ok: boolean }>(c, `/api/tasks/${encodeURIComponent(taskId)}/stop`, { method: "POST" }),
  steerTask: (c: DaemonConnection, taskId: string, instruction: string) =>
    req<{ ok: true; runId: string }>(c, `/api/tasks/${encodeURIComponent(taskId)}/steer`, {
      method: "POST",
      body: JSON.stringify({ instruction })
    }),
  getRunLogs: (c: DaemonConnection, runId: string, offset = 0) =>
    req<{ runId: string; entries: LogLine[]; nextOffset: number }>(c, `/api/runs/${encodeURIComponent(runId)}/logs?offset=${offset}`)
};
