import type { AcpProjectConfig, AttachedFolderInput, ApproveSpecInput, Artifact, BranchRebaseStatus, Checkpoint, CliSkill, RewindInput, ChatMessage, ChatSession, QueuedChatMessage, ChatUsageReport, CreateChatSessionInput, CreateDiffCommentInput, CreateMemoryInput, IssuePreviewInput, CreateSpecInput, CreateTaskInput, DiffComment, DryRunPreview, Event, InboxItem, InboxItemStatus, MemoryItem, MemoryKind, ModelCatalog, ModelSelection, ProviderState, ResolveInboxInput, RoutingSuggestion, PlaybookSuggestion, SavePlaybookInput, SetupInput, SetupProposal, SkillInstallRequest, SkillRef, SkillSummary, SupersedeMemoryInput, Task, TaskRun, TokenUsage, UpdateChatSessionInput, Workspace } from "@acp/shared";
import type { AccountLoginStartResponse, CheckProposal, StartAccountLoginInput } from "@acp/shared";
import type { ContinueModelInput, NotificationPrefs, NotificationRequest, NotificationTarget, QuotaNoticeView, UpdateSelectionInput } from "@acp/shared";
import type { StartVaultSyncInput, UpdateVaultConfigInput, VaultConfig, VaultSyncRecord } from "@acp/shared";
import type { FailedCheck, OpenPullRequestSchema, PullRequestPreviewInput, ResolveGithubEntitiesInput, ResolveGithubEntitiesResponse, TaskDiffSummary, FileRefDestination } from "@acp/shared";
import type { LogLine } from "./lib/log-merge";
import type { UpdateState } from "../main/update-state.js";

export interface DaemonConnection {
  baseUrl: string;
  wsUrl: string;
  token: string;
  /** The daemon belongs to another version of the app. */
  outdated: boolean;
}

declare global {
  interface Window {
    acpBridge: {
      platform: NodeJS.Platform;
      pathForFile(file: File): string;
      stopServiceAndQuit(): Promise<void>;
      getDaemonConnection(): Promise<DaemonConnection>;
      selectFolder(defaultPath?: string, fallbackPath?: string): Promise<string | null>;
      /** A Markdown file. */
      selectSkillFile(): Promise<string | null>;
      openInVsCode(targetPath: string): Promise<void>;
      openFileInVsCode(filePath: string, opts?: { line?: number; column?: number }): Promise<void>;
      openInObsidian(filePath: string): Promise<void>;
      openOnGithub(url: string): Promise<void>;
      notifications: {
        notify(input: NotificationRequest): Promise<void>;
        test(): Promise<void>;
        getPrefs(): Promise<NotificationPrefs>;
        setPrefs(prefs: NotificationPrefs): Promise<NotificationPrefs>;
        onNavigate(listener: (target: NotificationTarget) => void): () => void;
      };
      update: {
        getState(): Promise<UpdateState>;
        check(): Promise<void>;
        download(): Promise<void>;
        install(): Promise<void>;
        dismiss(): Promise<void>;
        openRelease(): Promise<void>;
        setAutoCheck(on: boolean): Promise<void>;
        onState(listener: (state: UpdateState) => void): () => void;
      };
    };
  }
}

/** What an agent would get from an issue, as the daemon built it. */
export interface IssuePreview {
  number: number;
  title: string;
  url: string;
  state: string;
  prompt: string;
  includedComments: number;
  excludedComments: number;
  truncated: boolean;
  /** A spec gets less of the issue than a task does. */
  specTruncated: boolean;
  hash: string;
}

export type OpenPullRequest = ReturnType<typeof OpenPullRequestSchema.parse>;

export interface PullRequestPreview {
  title: string;
  prompt: string;
  hash: string;
}

export interface RepoFileRefs {
  refs: string[];
  outside: string[];
  refused: { path: string; reason: "private" | "folder_outside" | "missing" }[];
}

export interface SkillList {
  skills: SkillSummary[];
  cli: CliSkill[];
  warning: string | null;
}

/** A skill, and the project it is looked up in. */
type SkillTarget = SkillRef & { workspaceId: string | null };
/** `folder` tells apart the skills that share a name. */
type SkillFolderTarget = SkillTarget & { folder: string };

/** An answer of the service that is not a success. The message ends with the status. */
export class RequestError extends Error {
  /** The service asks whether something that is there may be replaced. */
  readonly exists: boolean;

  constructor(readonly status: number, body: string) {
    super(errorText(status, body));
    this.exists = (jsonOf(body) as { exists?: unknown } | null)?.exists === true;
  }
}

function jsonOf(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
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
  if (!res.ok) throw new RequestError(res.status, await res.text());
  return (await res.json()) as T;
}

function errorText(status: number, body: string): string {
  const error = (jsonOf(body) as { error?: unknown } | null)?.error;
  if (typeof error === "string") return `${error} (${status})`;
  // Anything else is shown as it is.
  return body || `Request failed (${status})`;
}

type ChatTurn = { session: ChatSession; message: ChatMessage };
type TaskStart = { task: Task; run: TaskRun | null };

export const daemonApi = {
  listWorkspaces: (c: DaemonConnection) => req<{ workspaces: Workspace[] }>(c, "/api/workspaces"),
  listWorkspaceBranches: (c: DaemonConnection, workspaceId: string) =>
    req<{ branches: string[] }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/branches`),
  updateMainBranch: (c: DaemonConnection, workspaceId: string, mainBranch: string) =>
    req<Workspace>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/main-branch`, {
      method: "PUT", body: JSON.stringify({ mainBranch })
    }),
  searchFiles: (c: DaemonConnection, workspaceId: string, query: string) =>
    req<{ files: string[] }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/files?q=${encodeURIComponent(query)}`),
  fileRefs: (c: DaemonConnection, workspaceId: string, paths: string[], destination: FileRefDestination) =>
    req<RepoFileRefs>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/file-refs`, {
      method: "POST", body: JSON.stringify({ paths, destination })
    }),
  uploadAttachment: (c: DaemonConnection, workspaceId: string, name: string, file: File) =>
    req<{ ref: string; name: string }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/attachments?name=${encodeURIComponent(name)}`, {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file
    }),
  createWorkspace: (c: DaemonConnection, body: { name: string; rootPath: string; mainBranch?: string }) =>
    req<Workspace>(c, "/api/workspaces", { method: "POST", body: JSON.stringify(body) }),
  updateAttachedFolders: (c: DaemonConnection, workspaceId: string, folders: AttachedFolderInput[]) =>
    req<{ workspace: Workspace }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/attached-folders`, {
      method: "PUT", body: JSON.stringify({ folders })
    }),
  getVaultConfig: (c: DaemonConnection) => req<{ config: VaultConfig }>(c, "/api/vault/config"),
  updateVaultConfig: (c: DaemonConnection, body: UpdateVaultConfigInput) =>
    req<{ config: VaultConfig }>(c, "/api/vault/config", { method: "PUT", body: JSON.stringify(body) }),
  updateWorkspaceVault: (c: DaemonConnection, workspaceId: string, vaultSubpath: string | null) =>
    req<{ workspace: Workspace }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/vault`, {
      method: "PUT", body: JSON.stringify({ vaultSubpath })
    }),
  listVaultSyncs: (c: DaemonConnection, workspaceId: string) =>
    req<{ syncs: VaultSyncRecord[] }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/vault/syncs`),
  startVaultSync: (c: DaemonConnection, workspaceId: string, body: StartVaultSyncInput = {}) =>
    req<{ sync: VaultSyncRecord }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/vault/sync`, { method: "POST", body: JSON.stringify(body) }),
  applyVaultSync: (c: DaemonConnection, syncId: string) =>
    req<{ sync: VaultSyncRecord }>(c, `/api/vault/syncs/${encodeURIComponent(syncId)}/apply`, { method: "POST" }),
  discardVaultSync: (c: DaemonConnection, syncId: string) =>
    req<{ sync: VaultSyncRecord }>(c, `/api/vault/syncs/${encodeURIComponent(syncId)}/discard`, { method: "POST" }),
  undoVaultSync: (c: DaemonConnection, syncId: string) =>
    req<{ sync: VaultSyncRecord }>(c, `/api/vault/syncs/${encodeURIComponent(syncId)}/undo`, { method: "POST" }),
  syncWorkspaceConfig: (c: DaemonConnection, workspaceId: string, allowBootstrapCommands?: boolean) =>
    req<{ workspace: Workspace; acpConfig: AcpProjectConfig | null }>(
      c,
      `/api/workspaces/${encodeURIComponent(workspaceId)}/sync-config`,
      {
        method: "POST",
        body: JSON.stringify(allowBootstrapCommands === undefined ? {} : { allowBootstrapCommands })
      }
    ),
  getWorkspaceSetup: (c: DaemonConnection, workspaceId: string) =>
    req<SetupProposal>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/setup`),
  saveWorkspaceSetup: (c: DaemonConnection, workspaceId: string, body: SetupInput) =>
    req<{ workspace: Workspace; acpConfig: AcpProjectConfig | null }>(
      c,
      `/api/workspaces/${encodeURIComponent(workspaceId)}/setup`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  getGithubState: (c: DaemonConnection, workspaceId: string) =>
    req<{ state: "ready" | "gh_missing" | "signed_out" | "no_remote"; repo: string | null }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/github`),
  resolveGithubEntities: (c: DaemonConnection, workspaceId: string, body: ResolveGithubEntitiesInput) =>
    req<ResolveGithubEntitiesResponse>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/github-entities`, {
      method: "POST", body: JSON.stringify(body)
    }),
  getTaskDiffSummary: (c: DaemonConnection, taskId: string) =>
    req<TaskDiffSummary>(c, `/api/tasks/${encodeURIComponent(taskId)}/diff-summary`),
  previewIssue: (c: DaemonConnection, workspaceId: string, body: IssuePreviewInput) =>
    req<IssuePreview>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/issues/preview`, { method: "POST", body: JSON.stringify(body) }),
  listPullRequests: (c: DaemonConnection, workspaceId: string) =>
    req<OpenPullRequest[]>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/pull-requests`),
  previewPullRequest: (c: DaemonConnection, workspaceId: string, body: PullRequestPreviewInput) =>
    req<PullRequestPreview>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/pull-requests/preview`, { method: "POST", body: JSON.stringify(body) }),
  listTasks: (c: DaemonConnection) => req<{ tasks: Task[] }>(c, "/api/tasks"),
  listProviders: (c: DaemonConnection) => req<{ providers: ProviderState[] }>(c, "/api/providers"),
  startAccountLogin: (c: DaemonConnection, body: StartAccountLoginInput) =>
    req<AccountLoginStartResponse>(c, "/api/accounts/logins", { method: "POST", body: JSON.stringify(body) }),
  cancelAccountLogin: (c: DaemonConnection, loginId: string) =>
    req<{ ok: true }>(c, `/api/accounts/logins/${encodeURIComponent(loginId)}`, { method: "DELETE" }),
  getModelCatalog: (c: DaemonConnection) => req<ModelCatalog>(c, "/api/model-catalog"),
  listQuotaNotices: (c: DaemonConnection) => req<{ notices: QuotaNoticeView[] }>(c, "/api/quota-notices"),
  dismissQuotaNotice: (c: DaemonConnection, id: string) =>
    req<{ notice: QuotaNoticeView }>(c, `/api/quota-notices/${encodeURIComponent(id)}/dismiss`, { method: "POST" }),
  runHealthCheck: (c: DaemonConnection) =>
    req<{ providers: ProviderState[] }>(c, "/api/providers/health-check", { method: "POST" }),
  resetCooldown: (c: DaemonConnection, id: string) =>
    req<{ provider: ProviderState }>(c, `/api/providers/${encodeURIComponent(id)}/reset-cooldown`, { method: "POST" }),
  getRoutingReport: (c: DaemonConnection) =>
    req<{ suggestions: RoutingSuggestion[]; totals: { membershipId: string; runs: number; units: number; usage: TokenUsage }[] }>(c, "/api/routing/suggestions"),
  applyRoutingSuggestion: (c: DaemonConnection, { maxScore, from, to }: RoutingSuggestion) =>
    req<{ ok: true }>(c, "/api/routing/suggestions/apply", { method: "POST", body: JSON.stringify({ maxScore, from, to }) }),
  previewDryRun: (c: DaemonConnection, body: CreateTaskInput) =>
    req<DryRunPreview>(c, "/api/tasks/dry-run", { method: "POST", body: JSON.stringify(body) }),
  createTask: (c: DaemonConnection, body: CreateTaskInput) =>
    req<TaskStart>(c, "/api/tasks", { method: "POST", body: JSON.stringify(body) }),
  getTaskDetail: (c: DaemonConnection, taskId: string) =>
    req<{ task: Task; runs: TaskRun[]; events: Event[]; diff: string; diffError?: string; comments: DiffComment[]; artifacts: Artifact[]; inboxItems: InboxItem[]; checkpoints: Checkpoint[]; mergeBlocker: string | null }>(c, `/api/tasks/${encodeURIComponent(taskId)}`),
  updateTaskSelection: (c: DaemonConnection, taskId: string, body: UpdateSelectionInput) =>
    req<{ task: Task }>(c, `/api/tasks/${encodeURIComponent(taskId)}/selection`, { method: "PATCH", body: JSON.stringify(body) }),
  rewind: (c: DaemonConnection, checkpointId: string, body: RewindInput) =>
    req<TaskStart>(c, `/api/checkpoints/${encodeURIComponent(checkpointId)}/rewind`, { method: "POST", body: JSON.stringify(body) }),
  getRebaseStatus: (c: DaemonConnection) => req<{ items: Record<string, BranchRebaseStatus> }>(c, "/api/rebase-status"),
  updateFromMain: (c: DaemonConnection, taskId: string) =>
    req<{ task: Task; result: "updated" | "conflict" }>(c, `/api/tasks/${encodeURIComponent(taskId)}/update-from-main`, { method: "POST" }),
  listInbox: (c: DaemonConnection, status?: InboxItemStatus) =>
    req<{ items: InboxItem[] }>(c, `/api/inbox${status ? `?status=${encodeURIComponent(status)}` : ""}`),
  resolveInboxItem: (c: DaemonConnection, id: string, decision: ResolveInboxInput["decision"], note?: string, selection?: ModelSelection, switchToFullAuto?: boolean) =>
    req<{ item: InboxItem; task: Task }>(c, `/api/inbox/${encodeURIComponent(id)}/resolve`, {
      method: "POST", body: JSON.stringify({ decision, note, selection, ...(switchToFullAuto === true && { switchToFullAuto }) })
    }),
  listTaskArtifacts: (c: DaemonConnection, taskId: string) =>
    req<{ artifacts: Artifact[] }>(c, `/api/tasks/${encodeURIComponent(taskId)}/artifacts`),
  verifyTask: (c: DaemonConnection, taskId: string) =>
    req<{ artifact: Artifact }>(c, `/api/tasks/${encodeURIComponent(taskId)}/verify`, { method: "POST" }),
  getTaskDiffFile: (c: DaemonConnection, taskId: string, filePath: string, oldPath?: string) => {
    const query = new URLSearchParams({ path: filePath });
    if (oldPath !== undefined && oldPath !== filePath) query.set("oldPath", oldPath);
    return req<{ oldContents: string; newContents: string }>(c, `/api/tasks/${encodeURIComponent(taskId)}/diff/file?${query}`);
  },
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
  archiveTask: (c: DaemonConnection, taskId: string, archived: boolean) =>
    req<{ task: Task }>(c, `/api/tasks/${encodeURIComponent(taskId)}/archive`, {
      method: "POST", body: JSON.stringify({ archived })
    }),
  deleteTask: (c: DaemonConnection, taskId: string, confirmation: { stopRunning?: boolean; discardChanges?: boolean } = {}) =>
    req<{ ok: true }>(c, `/api/tasks/${encodeURIComponent(taskId)}`, { method: "DELETE", body: JSON.stringify(confirmation) }),
  discardTask: (c: DaemonConnection, taskId: string) =>
    req<{ task: Task }>(c, `/api/tasks/${encodeURIComponent(taskId)}/discard`, { method: "POST" }),
  steerTask: (c: DaemonConnection, taskId: string, instruction: string, skills?: SkillRef[], selection?: ModelSelection) =>
    req<{ ok: true; runId: string | null }>(c, `/api/tasks/${encodeURIComponent(taskId)}/steer`, {
      method: "POST",
      body: JSON.stringify({ instruction, skills, selection })
    }),
  getRunLogs: (c: DaemonConnection, runId: string, offset = 0) =>
    req<{ runId: string; entries: LogLine[]; nextOffset: number }>(c, `/api/runs/${encodeURIComponent(runId)}/logs?offset=${offset}`),
  listPlaybooks: (c: DaemonConnection, workspaceId: string) =>
    req<{ playbooks: PlaybookSuggestion[] }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/playbooks`),
  savePlaybook: (c: DaemonConnection, workspaceId: string, signature: string, body: SavePlaybookInput) =>
    req<{ ok: true }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/playbooks/${encodeURIComponent(signature)}/save`, { method: "POST", body: JSON.stringify(body) }),
  dismissPlaybook: (c: DaemonConnection, workspaceId: string, signature: string) =>
    req<{ ok: true }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/playbooks/${encodeURIComponent(signature)}/dismiss`, { method: "POST" }),
  listMemory: (c: DaemonConnection, workspaceId: string, opts: { q?: string; kind?: MemoryKind; includeSuperseded?: boolean } = {}) => {
    const qs = new URLSearchParams();
    if (opts.q) qs.set("q", opts.q);
    if (opts.kind) qs.set("kind", opts.kind);
    if (opts.includeSuperseded) qs.set("includeSuperseded", "true");
    return req<{ items: MemoryItem[] }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/memory?${qs}`);
  },
  addMemory: (c: DaemonConnection, workspaceId: string, body: CreateMemoryInput) =>
    req<{ item: MemoryItem }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/memory`, { method: "POST", body: JSON.stringify(body) }),
  supersedeMemory: (c: DaemonConnection, id: string, body: SupersedeMemoryInput) =>
    req<{ superseded: MemoryItem; replacement: MemoryItem }>(c, `/api/memory/${encodeURIComponent(id)}/supersede`, { method: "POST", body: JSON.stringify(body) }),
  listSpecs: (c: DaemonConnection, workspaceId: string) =>
    req<{ specs: Artifact[] }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/specs`),
  createSpec: (c: DaemonConnection, workspaceId: string, input: CreateSpecInput) =>
    req<{ spec: Artifact }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/specs`, { method: "POST", body: JSON.stringify(input) }),
  updateSpecSelection: (c: DaemonConnection, specId: string, body: UpdateSelectionInput) =>
    req<{ spec: Artifact }>(c, `/api/specs/${encodeURIComponent(specId)}/selection`, { method: "PATCH", body: JSON.stringify(body) }),
  continueSpec: (c: DaemonConnection, specId: string, body: ContinueModelInput) =>
    req<{ spec: Artifact }>(c, `/api/specs/${encodeURIComponent(specId)}/continue`, { method: "POST", body: JSON.stringify(body) }),
  approveSpec: (c: DaemonConnection, specId: string, resolutions: ApproveSpecInput["resolutions"]) =>
    req<{ spec: Artifact }>(c, `/api/specs/${encodeURIComponent(specId)}/approve`, { method: "POST", body: JSON.stringify({ resolutions }) }),
  publishTask: (c: DaemonConnection, taskId: string) =>
    req<{ task: Task; url: string; created: boolean }>(c, `/api/tasks/${encodeURIComponent(taskId)}/pull-request`, { method: "POST" }),
  getReviewComments: (c: DaemonConnection, taskId: string, includeOutsiders: boolean) =>
    req<{ added: number; updated: number; skippedOutsiders: number; outdated: number }>(c, `/api/tasks/${encodeURIComponent(taskId)}/pull-request/comments`, {
      method: "POST", body: JSON.stringify({ includeOutsiders })
    }),
  getFailedChecks: (c: DaemonConnection, taskId: string) =>
    req<{ checks: FailedCheck[] }>(c, `/api/tasks/${encodeURIComponent(taskId)}/pull-request/checks`),
  fixChecks: (c: DaemonConnection, taskId: string, names: string[]) =>
    req<{ run: TaskRun }>(c, `/api/tasks/${encodeURIComponent(taskId)}/pull-request/checks/fix`, {
      method: "POST", body: JSON.stringify({ names })
    }),
  fixComment: (c: DaemonConnection, taskId: string, commentId: string) =>
    req<{ comment: DiffComment; run: TaskRun }>(c, `/api/tasks/${encodeURIComponent(taskId)}/comments/${encodeURIComponent(commentId)}/fix`, { method: "POST" }),
  enqueueMerge: (c: DaemonConnection, taskId: string) =>
    req<{ task: Task }>(c, `/api/tasks/${encodeURIComponent(taskId)}/enqueue-merge`, { method: "POST" }),
  listChats: (c: DaemonConnection, workspaceId: string) =>
    req<{ sessions: ChatSession[] }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/chats`),
  createChat: (c: DaemonConnection, workspaceId: string, body: CreateChatSessionInput) =>
    req<{ session: ChatSession }>(c, `/api/workspaces/${encodeURIComponent(workspaceId)}/chats`, { method: "POST", body: JSON.stringify(body) }),
  getChatDetail: (c: DaemonConnection, chatId: string) =>
    req<{ session: ChatSession; messages: ChatMessage[]; tasks: Task[] }>(c, `/api/chats/${encodeURIComponent(chatId)}`),
  branchChat: (c: DaemonConnection, chatId: string, messageId: string) =>
    req<{ session: ChatSession }>(c, `/api/chats/${encodeURIComponent(chatId)}/branch`, { method: "POST", body: JSON.stringify({ messageId }) }),
  getChatUsage: (c: DaemonConnection, chatId: string) =>
    req<ChatUsageReport>(c, `/api/chats/${encodeURIComponent(chatId)}/usage`),
  listChatChecks: (c: DaemonConnection, chatId: string) =>
    req<{ checks: CheckProposal[] }>(c, `/api/chats/${encodeURIComponent(chatId)}/checks`),
  runChatCheck: (c: DaemonConnection, chatId: string, checkId: string) =>
    req<{ check: CheckProposal }>(c, `/api/chats/${encodeURIComponent(chatId)}/checks/${encodeURIComponent(checkId)}/run`, { method: "POST" }),
  dismissChatCheck: (c: DaemonConnection, chatId: string, checkId: string) =>
    req<{ check: CheckProposal }>(c, `/api/chats/${encodeURIComponent(chatId)}/checks/${encodeURIComponent(checkId)}/dismiss`, { method: "POST" }),
  updateChat: (c: DaemonConnection, chatId: string, body: UpdateChatSessionInput) =>
    req<{ session: ChatSession }>(c, `/api/chats/${encodeURIComponent(chatId)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteChat: (c: DaemonConnection, chatId: string, confirmation: { stopRunning?: boolean; discardChanges?: boolean } = {}) =>
    req<{ ok: true }>(c, `/api/chats/${encodeURIComponent(chatId)}`, { method: "DELETE", body: JSON.stringify(confirmation) }),
  continueChat: (c: DaemonConnection, chatId: string, body: ContinueModelInput) =>
    req<{ session: ChatSession }>(c, `/api/chats/${encodeURIComponent(chatId)}/continue`, { method: "POST", body: JSON.stringify(body) }),
  sendChatMessage: (c: DaemonConnection, chatId: string, content: string, skills?: SkillRef[]) =>
    req<ChatTurn>(c, `/api/chats/${encodeURIComponent(chatId)}/messages`, { method: "POST", body: JSON.stringify({ content, skills }) }),
  queueChatMessage: (c: DaemonConnection, chatId: string, content: string, skills?: SkillRef[]) =>
    req<{ session: ChatSession }>(c, `/api/chats/${encodeURIComponent(chatId)}/queued`, { method: "PUT", body: JSON.stringify({ content, skills }) }),
  dropQueuedChatMessage: (c: DaemonConnection, chatId: string) =>
    req<{ session: ChatSession; removed: QueuedChatMessage | null }>(c, `/api/chats/${encodeURIComponent(chatId)}/queued`, { method: "DELETE" }),
  sendQueuedChatMessage: (c: DaemonConnection, chatId: string) =>
    req<{ session: ChatSession }>(c, `/api/chats/${encodeURIComponent(chatId)}/queued/send`, { method: "POST" }),
  stopChat: (c: DaemonConnection, chatId: string) =>
    req<{ ok: true }>(c, `/api/chats/${encodeURIComponent(chatId)}/stop`, { method: "POST" }),
  summarizeTaskInChat: (c: DaemonConnection, chatId: string, taskId: string) =>
    req<ChatTurn>(c, `/api/chats/${encodeURIComponent(chatId)}/summarize-task`, { method: "POST", body: JSON.stringify({ taskId }) }),
  listSkills: (c: DaemonConnection, workspaceId: string | null) =>
    req<SkillList>(c, `/api/skills${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`),
  readSkill: (c: DaemonConnection, { scope, name, workspaceId, folder }: SkillFolderTarget) =>
    req<{ skillMd: string; hash: string; version: string }>(c, `/api/skills/${scope}/${encodeURIComponent(name)}?${new URLSearchParams({ folder, ...(workspaceId && { workspaceId }) })}`),
  setSkillEnabled: (c: DaemonConnection, body: SkillTarget & { enabled: boolean }) =>
    req<{ ok: true }>(c, "/api/skills/enabled", { method: "POST", body: JSON.stringify(body) }),
  saveSkill: (c: DaemonConnection, body: SkillFolderTarget & { skillMd: string; version: string }) =>
    req<{ ok: true }>(c, "/api/skills/save", { method: "POST", body: JSON.stringify(body) }),
  deleteSkill: (c: DaemonConnection, body: SkillFolderTarget) =>
    req<{ ok: true }>(c, "/api/skills/delete", { method: "POST", body: JSON.stringify(body) }),
  trustSkills: (c: DaemonConnection, workspaceId: string, skills: { name: string; hash: string }[]) =>
    req<{ ok: true }>(c, "/api/skills/trust", { method: "POST", body: JSON.stringify({ workspaceId, skills }) }),
  importSkill: (c: DaemonConnection, path: string, scope: "project" | "global", workspaceId: string | null) =>
    req<{ skill: SkillRef }>(c, "/api/skills/import", { method: "POST", body: JSON.stringify({ path, scope, workspaceId }) }),
  listSkillInstalls: (c: DaemonConnection) =>
    req<{ requests: SkillInstallRequest[] }>(c, "/api/skills/installs?status=pending"),
  proposeSkill: (c: DaemonConnection, url: string, workspaceId: string | null) =>
    req<{ request: SkillInstallRequest }>(c, "/api/skills/installs", { method: "POST", body: JSON.stringify({ url, workspaceId }) }),
  readInstallFile: (c: DaemonConnection, id: string, path: string) =>
    req<{ path: string; text: string }>(c, `/api/skills/installs/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`),
  approveSkill: (c: DaemonConnection, id: string, scope: "project" | "global", replace: boolean) =>
    req<{ request: SkillInstallRequest; skill: SkillRef; needsCommit: boolean }>(c, `/api/skills/installs/${encodeURIComponent(id)}/approve`,
      { method: "POST", body: JSON.stringify({ scope, replace }) }),
  dismissSkill: (c: DaemonConnection, id: string) =>
    req<{ request: SkillInstallRequest }>(c, `/api/skills/installs/${encodeURIComponent(id)}/dismiss`, { method: "POST" }),
  chooseCliSkill: (c: DaemonConnection, realPath: string, choice: "move" | "keep" | "ignore") =>
    req<{ ok: true }>(c, "/api/skills/cli-choice", { method: "POST", body: JSON.stringify({ realPath, choice }) }),
  undoCliSkillMove: (c: DaemonConnection, realPath: string) =>
    req<{ ok: true }>(c, "/api/skills/cli-undo", { method: "POST", body: JSON.stringify({ realPath }) })
};
