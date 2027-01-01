import crypto from "node:crypto";
import type Database from "better-sqlite3";
import {
  initialSelectionState, ModelSelectionSchema, type ModelSelection,
  type RanWith,
  type TaskFailure,
  type TaskDenied,
  AcpProjectConfigSchema,
  AttachedFolderSchema,
  type AcpProjectConfig,
  type AttachedFolder,
  type Artifact,
  type ArtifactKind,
  type ChatMessage,
  type ChatMessageRole,
  type ChatSession,
  type QueuedChatMessage,
  type ChatSessionStatus,
  type CreateMemoryInput,
  type MemoryItem,
  type MemoryKind,
  type MemoryStatus,
  type SupersedeMemoryInput,
  type DiffComment,
  type DiffCommentStatus,
  type EffortLevel,
  type ErrorClass,
  type Event,
  type EventType,
  type InboxItem,
  type InboxItemKind,
  type InboxItemStatus,
  type PermissionMode,
  type ProviderHealthStatus,
  type ProviderMembershipConfig,
  type ProviderState,
  type ResolveInboxInput,
  type Task,
  type TaskProfileId,
  type TaskRun,
  type TaskRunStatus,
  type TaskStatus,
  type Workspace
} from "@acp/shared";
import { InsightStore } from "./insight-store.js";
import { ModelStore, readChoice, readPendingTurn, readState, serializeQueuedStart, type QueuedStart } from "./model-store.js";
import { SkillDb } from "./skill-db.js";

interface WorkspaceRow {
  id: string;
  name: string;
  root_path: string;
  main_branch: string;
  acp_config_json: string | null;
  attached_folders_json: string;
  vault_subpath: string | null;
  allow_bootstrap_commands: number;
  created_at: string;
  updated_at: string;
}

interface DiffCommentRow {
  id: string;
  task_id: string;
  file_path: string;
  start_line: number;
  end_line: number;
  code_snippet: string;
  body: string;
  status: DiffCommentStatus;
  triggered_run_id: string | null;
  created_at: string;
  resolved_at: string | null;
  external_id: string | null;
  author: string | null;
  author_association: string | null;
}

interface TaskRow {
  archived_at: string | null;
  failure_json: string | null;
  ran_with_json: string | null;
  denied_json: string | null;
  selection_state_json: string | null;
  id: string;
  workspace_id: string;
  prompt: string;
  profile: TaskProfileId;
  permission_mode: PermissionMode;
  status: TaskStatus;
  worktree_path: string | null;
  branch_name: string | null;
  base_branch: string | null;
  run_count: number;
  handoff_count: number;
  chat_session_id: string | null;
  depends_on_json: string;
  spec_artifact_id: string | null;
  port_base: number | null;
  merge_queued_at: string | null;
  parent_checkpoint_id: string | null;
  issue_number: number | null;
  pr_number: number | null;
  pr_head_branch: string | null;
  pr_head_oid: string | null;
  pr_url: string | null;
  branch_pushed: number;
  created_at: string;
  updated_at: string;
}

interface MemoryItemRow {
  id: string;
  workspace_id: string;
  kind: MemoryKind;
  title: string;
  content: string;
  tags_json: string;
  status: MemoryStatus;
  superseded_by: string | null;
  source_task_id: string | null;
  created_at: string;
  updated_at: string;
}

interface ChatSessionRow {
  branched_from_chat_id: string | null;
  lead_state_json: string | null;
  worker_selection_json: string | null;
  pending_turn_json: string | null;
  id: string;
  workspace_id: string;
  title: string;
  membership_id: string | null;
  adapter: string | null;
  model: string | null;
  effort: EffortLevel | null;
  external_session_id: string | null;
  auto_wake: number;
  status: ChatSessionStatus;
  created_at: string;
  updated_at: string;
  queued_json: string | null;
}

interface ChatMessageRow {
  id: string;
  chat_session_id: string;
  role: ChatMessageRole;
  content: string;
  linked_task_ids_json: string;
  membership_id: string | null;
  created_at: string;
}

interface MemoryQueryOptions {
  kind?: MemoryKind;
  includeSuperseded?: boolean;
  limit?: number;
}

type ChatSessionPatch = Partial<
  Pick<
    ChatSession,
    "title" | "membershipId" | "adapter" | "model" | "effort" | "externalSessionId" | "autoWake" | "status"
    | "branchedFromChatId"
  >
> & { queued?: QueuedChatMessage | null };

const CHAT_SESSION_COLUMNS: Record<keyof ChatSessionPatch, string> = {
  branchedFromChatId: "branched_from_chat_id",
  title: "title",
  membershipId: "membership_id",
  adapter: "adapter",
  model: "model",
  effort: "effort",
  externalSessionId: "external_session_id",
  autoWake: "auto_wake",
  status: "status",
  queued: "queued_json"
};


export function escapeFtsQuery(raw: string): string {
  return (
    raw
      .replace(/["*^:(){}[\]\\\-\0]/g, " ")
      .split(/\s+/)
      // A punctuation-only token becomes an empty phrase that would make the whole AND match nothing.
      .filter((t) => /[\p{L}\p{N}]/u.test(t))
      .map((t) => `"${t}"`)
      .join(" AND ")
  );
}

interface TaskRunRow {
  selection_json: string | null;
  id: string;
  task_id: string;
  provider: string;
  membership_id: string | null;
  external_session_id: string | null;
  handoff_from_run_id: string | null;
  error_class: ErrorClass | null;
  summary: string | null;
  status: TaskRunStatus;
  pid: number | null;
  log_path: string;
  exit_code: number | null;
  started_at: string;
  ended_at: string | null;
  model: string | null;
  effort: EffortLevel | null;
}

interface InboxItemRow {
  id: string;
  task_id: string;
  run_id: string | null;
  kind: InboxItemKind;
  status: InboxItemStatus;
  title: string;
  detail: string;
  payload_json: string;
  resolution_note: string | null;
  created_at: string;
  resolved_at: string | null;
}

interface ArtifactRow {
  id: string;
  workspace_id: string;
  task_id: string | null;
  run_id: string | null;
  kind: ArtifactKind;
  title: string;
  payload_json: string;
  created_at: string;
}

interface ProviderStateRow {
  membership_id: string;
  adapter: string;
  label: string;
  priority: number;
  enabled: number;
  health_status: ProviderHealthStatus;
  concurrency_limit: number;
  window_count: number;
  window_limit: number;
  window_started_at: string | null;
  cooldown_until: string | null;
  last_error: string | null;
  last_health_check_at: string | null;
  manual_reset_at: string | null;
}

interface EventRow {
  id: number;
  task_id: string;
  run_id: string | null;
  type: EventType;
  payload_json: string;
  log_offset: number | null;
  created_at: string;
}

// Corrupt or outdated stored JSON degrades to null instead of breaking workspace reads.
const parseAcpConfig = (json: string | null): AcpProjectConfig | null => {
  if (!json) return null;
  try {
    const parsed = AcpProjectConfigSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const parseAttachedFolders = (json: string | null): AttachedFolder[] => {
  if (!json) return [];
  try {
    const items: unknown = JSON.parse(json);
    if (!Array.isArray(items)) return [];
    return items.flatMap((item: unknown) => {
      const parsed = AttachedFolderSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
};

const mapWorkspace = (r: WorkspaceRow): Workspace => ({
  id: r.id,
  name: r.name,
  rootPath: r.root_path,
  mainBranch: r.main_branch,
  allowBootstrapCommands: Boolean(r.allow_bootstrap_commands),
  acpConfig: parseAcpConfig(r.acp_config_json),
  attachedFolders: parseAttachedFolders(r.attached_folders_json),
  vaultSubpath: r.vault_subpath ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at
});

const mapDiffComment = (r: DiffCommentRow): DiffComment => ({
  id: r.id,
  taskId: r.task_id,
  filePath: r.file_path,
  startLine: r.start_line,
  endLine: r.end_line,
  codeSnippet: r.code_snippet,
  body: r.body,
  status: r.status,
  triggeredRunId: r.triggered_run_id,
  createdAt: r.created_at,
  resolvedAt: r.resolved_at,
  externalId: r.external_id,
  author: r.author,
  authorAssociation: r.author_association
});

const mapTask = (r: TaskRow): Task => ({
  archivedAt: r.archived_at,
  ...(r.selection_state_json != null && { selectionState: readState(r.selection_state_json) }),
  ...(r.failure_json != null && JSON.parse(r.failure_json) as TaskFailure),
  ...(r.ran_with_json != null && JSON.parse(r.ran_with_json) as RanWith),
  ...(r.denied_json != null && { denied: JSON.parse(r.denied_json) as TaskDenied }),
  id: r.id,
  workspaceId: r.workspace_id,
  prompt: r.prompt,
  profile: r.profile,
  permissionMode: r.permission_mode,
  status: r.status,
  chatSessionId: r.chat_session_id ?? null,
  worktreePath: r.worktree_path,
  branchName: r.branch_name,
  baseBranch: r.base_branch,
  runCount: r.run_count,
  handoffCount: r.handoff_count,
  dependsOn: JSON.parse(r.depends_on_json) as string[],
  specArtifactId: r.spec_artifact_id,
  portBase: r.port_base,
  mergeQueuedAt: r.merge_queued_at,
  parentCheckpointId: r.parent_checkpoint_id,
  issueNumber: r.issue_number,
  prNumber: r.pr_number,
  prUrl: r.pr_url,
  prHeadBranch: r.pr_head_branch,
  prHeadOid: r.pr_head_oid,
  branchPushed: Boolean(r.branch_pushed),
  createdAt: r.created_at,
  updatedAt: r.updated_at
});

const mapMemoryItem = (r: MemoryItemRow): MemoryItem => ({
  id: r.id,
  workspaceId: r.workspace_id,
  kind: r.kind,
  title: r.title,
  content: r.content,
  tags: JSON.parse(r.tags_json) as string[],
  status: r.status,
  supersededBy: r.superseded_by,
  sourceTaskId: r.source_task_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at
});

const mapChatSession = (r: ChatSessionRow): ChatSession => ({
  branchedFromChatId: r.branched_from_chat_id,
  ...(r.lead_state_json != null && { leadState: readState(r.lead_state_json) }),
  ...(r.worker_selection_json != null && { workerSelection: readChoice(r.worker_selection_json) }),
  ...(r.queued_json != null && { queued: JSON.parse(r.queued_json) as QueuedChatMessage }),
  ...(r.status === "awaiting_model" && r.pending_turn_json != null && { pauseId: readPendingTurn(r.pending_turn_json).pauseId }),
  id: r.id,
  workspaceId: r.workspace_id,
  title: r.title,
  membershipId: r.membership_id,
  adapter: r.adapter,
  model: r.model,
  effort: r.effort,
  externalSessionId: r.external_session_id,
  autoWake: Boolean(r.auto_wake),
  status: r.status,
  createdAt: r.created_at,
  updatedAt: r.updated_at
});

const mapChatMessage = (r: ChatMessageRow): ChatMessage => ({
  id: r.id,
  chatSessionId: r.chat_session_id,
  role: r.role,
  content: r.content,
  linkedTaskIds: JSON.parse(r.linked_task_ids_json) as string[],
  membershipId: r.membership_id,
  createdAt: r.created_at
});

const mapRun = (r: TaskRunRow): TaskRun => ({
  ...(r.selection_json != null && { selection: readChoice(r.selection_json) }),
  id: r.id,
  taskId: r.task_id,
  provider: r.provider,
  membershipId: r.membership_id,
  externalSessionId: r.external_session_id,
  handoffFromRunId: r.handoff_from_run_id,
  errorClass: r.error_class,
  summary: r.summary,
  status: r.status,
  pid: r.pid,
  logPath: r.log_path,
  exitCode: r.exit_code,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  model: r.model,
  effort: r.effort
});

const mapInboxItem = (r: InboxItemRow): InboxItem => ({
  id: r.id,
  taskId: r.task_id,
  runId: r.run_id,
  kind: r.kind,
  status: r.status,
  title: r.title,
  detail: r.detail,
  payload: JSON.parse(r.payload_json) as Record<string, unknown>,
  resolutionNote: r.resolution_note,
  createdAt: r.created_at,
  resolvedAt: r.resolved_at
});

const mapArtifact = (r: ArtifactRow): Artifact => ({
  id: r.id,
  workspaceId: r.workspace_id,
  taskId: r.task_id,
  runId: r.run_id,
  kind: r.kind,
  title: r.title,
  payload: JSON.parse(r.payload_json) as Record<string, unknown>,
  createdAt: r.created_at
});

const mapProviderState = (r: ProviderStateRow): ProviderState => ({
  membershipId: r.membership_id,
  adapter: r.adapter,
  label: r.label,
  priority: r.priority,
  enabled: Boolean(r.enabled),
  healthStatus: r.health_status,
  activeRuns: 0,
  concurrencyLimit: r.concurrency_limit,
  windowCount: r.window_count,
  windowLimit: r.window_limit,
  windowStartedAt: r.window_started_at,
  cooldownUntil: r.cooldown_until,
  lastError: r.last_error,
  lastHealthCheckAt: r.last_health_check_at,
  manualResetAt: r.manual_reset_at,
  quota: []
});

const mapEvent = (r: EventRow): Event => ({
  id: r.id,
  taskId: r.task_id,
  runId: r.run_id,
  type: r.type,
  payload: JSON.parse(r.payload_json) as Record<string, unknown>,
  logOffset: r.log_offset,
  createdAt: r.created_at
});

export class DaemonRepository {
  private readonly deletingChats = new Set<string>();

  beginChatDeletion(id: string): void {
    if (this.deletingChats.has(id)) throw Object.assign(new Error("Chat deletion is already in progress."), { code: "CONFLICT" });
    this.deletingChats.add(id);
  }

  endChatDeletion(id: string): void {
    this.deletingChats.delete(id);
  }

  isChatBeingDeleted(id: string): boolean {
    return this.deletingChats.has(id);
  }

  checkDeletionReferences(ids: string[], chatId?: string): void {
    const removed = new Set(ids);
    const conflict = (message: string) => Object.assign(new Error(message), { code: "CONFLICT" });
    for (const task of this.listTasks()) {
      if (removed.has(task.id)) {
        if (task.specArtifactId) throw conflict("This task belongs to a spec plan. Deleting it would break the plan.");
      } else if (task.dependsOn.some((id) => removed.has(id))) {
        throw conflict(`Task ${task.id} depends on this work. Delete that task first.`);
      }
    }
    const chat = chatId && this.getChatSession(chatId);
    if (chat && this.listSpecArtifacts(chat.workspaceId).some((spec) => spec.payload.chatSessionId === chatId)) {
      throw conflict("A spec plan uses this chat. Deleting it would break the plan.");
    }
  }

  /** Returns the surviving chats whose pending report was cancelled. */
  deleteRows(ids: string[], chatId?: string): ChatSession[] {
    return this.runInTransaction(() => {
      this.checkDeletionReferences(ids, chatId);
      // A paused report about a removed task can never be continued, and it would block the chat.
      const reset: ChatSession[] = [];
      for (const workspace of this.listWorkspaces()) {
        for (const chat of this.listChatSessions(workspace.id)) {
          const report = chat.id !== chatId && this.models.pendingTurn(chat.id)?.reportTaskId;
          if (!report || !ids.includes(report) || chat.status === "running") continue;
          this.models.setPendingTurn(chat.id, null);
          reset.push(chat.status === "awaiting_model" ? this.updateChatSession(chat.id, { status: "idle" })! : chat);
        }
      }
      const remove = this.db.prepare("DELETE FROM tasks WHERE id = ?");
      for (const id of ids) remove.run(id);
      if (chatId) {
        this.db.prepare("UPDATE skill_installs SET chat_session_id = NULL WHERE chat_session_id = ?").run(chatId);
        this.db.prepare("DELETE FROM chat_sessions WHERE id = ?").run(chatId);
      }
      return reset;
    });
  }

  /** Account limits, run facts and repeated failures. */
  readonly insights: InsightStore;
  readonly skills: SkillDb;
  readonly models: ModelStore;

  constructor(private readonly db: Database.Database) {
    this.insights = new InsightStore(db);
    this.skills = new SkillDb(db);
    this.models = new ModelStore(db);
  }

  private withQuota(row: ProviderStateRow): ProviderState {
    return { ...mapProviderState(row), quota: this.insights.listQuota(row.membership_id) };
  }

  createWorkspace(input: {
    name: string;
    rootPath: string;
    mainBranch?: string;
    acpConfig?: AcpProjectConfig | null;
    allowBootstrapCommands?: boolean;
  }): Workspace {
    const now = new Date().toISOString();
    const id = `ws_${crypto.randomUUID().slice(0, 8)}`;
    const mainBranch = input.mainBranch ?? "main";
    const acpConfig = input.acpConfig ?? null;
    const allowBootstrapCommands = input.allowBootstrapCommands ?? false;
    this.db
      .prepare(
        "INSERT INTO workspaces (id, name, root_path, main_branch, acp_config_json, allow_bootstrap_commands, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        id,
        input.name,
        input.rootPath,
        mainBranch,
        acpConfig ? JSON.stringify(acpConfig) : null,
        Number(allowBootstrapCommands),
        now,
        now
      );
    return {
      id,
      name: input.name,
      rootPath: input.rootPath,
      mainBranch,
      allowBootstrapCommands,
      acpConfig,
      attachedFolders: [],
      vaultSubpath: null,
      createdAt: now,
      updatedAt: now
    };
  }

  setWorkspaceMainBranch(id: string, mainBranch: string): void {
    this.db.prepare("UPDATE workspaces SET main_branch = ?, updated_at = ? WHERE id = ?").run(mainBranch, new Date().toISOString(), id);
  }

  updateWorkspaceAcpConfig(
    id: string,
    acpConfig: AcpProjectConfig | null,
    allowBootstrapCommands?: boolean
  ): Workspace | null {
    const now = new Date().toISOString();
    const json = acpConfig ? JSON.stringify(acpConfig) : null;
    if (allowBootstrapCommands === undefined) {
      this.db
        .prepare("UPDATE workspaces SET acp_config_json = ?, updated_at = ? WHERE id = ?")
        .run(json, now, id);
    } else {
      this.db
        .prepare("UPDATE workspaces SET acp_config_json = ?, allow_bootstrap_commands = ?, updated_at = ? WHERE id = ?")
        .run(json, Number(allowBootstrapCommands), now, id);
    }
    return this.getWorkspace(id);
  }

  updateWorkspaceAttachedFolders(workspaceId: string, folders: AttachedFolder[]): Workspace {
    const row = this.db
      .prepare("UPDATE workspaces SET attached_folders_json = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(JSON.stringify(folders), new Date().toISOString(), workspaceId) as WorkspaceRow | undefined;
    if (!row) throw new Error("Workspace not found");
    return mapWorkspace(row);
  }

  updateWorkspaceVaultSubpath(workspaceId: string, vaultSubpath: string | null): Workspace {
    const row = this.db
      .prepare("UPDATE workspaces SET vault_subpath = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(vaultSubpath, new Date().toISOString(), workspaceId) as WorkspaceRow | undefined;
    if (!row) throw new Error("Workspace not found");
    return mapWorkspace(row);
  }

  createDiffComment(input: {
    taskId: string;
    filePath: string;
    startLine: number;
    endLine: number;
    codeSnippet?: string;
    body: string;
    externalId?: string;
    author?: string;
    authorAssociation?: string;
  }): DiffComment {
    const id = `cmt_${crypto.randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const codeSnippet = input.codeSnippet ?? "";
    this.db
      .prepare(
        `INSERT INTO diff_comments (id, task_id, file_path, start_line, end_line, code_snippet, body, status, triggered_run_id, created_at, resolved_at, external_id, author, author_association)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, NULL, ?, ?, ?)`
      )
      .run(id, input.taskId, input.filePath, input.startLine, input.endLine, codeSnippet, input.body, createdAt, input.externalId ?? null, input.author ?? null, input.authorAssociation ?? null);
    return {
      id,
      taskId: input.taskId,
      filePath: input.filePath,
      startLine: input.startLine,
      endLine: input.endLine,
      codeSnippet,
      body: input.body,
      status: "open",
      triggeredRunId: null,
      createdAt,
      resolvedAt: null,
      externalId: input.externalId ?? null,
      author: input.author ?? null,
      authorAssociation: input.authorAssociation ?? null
    };
  }

  findExternalComment(taskId: string, externalId: string): DiffComment | null {
    const row = this.db.prepare("SELECT * FROM diff_comments WHERE task_id = ? AND external_id = ?")
      .get(taskId, externalId) as DiffCommentRow | undefined;
    return row ? mapDiffComment(row) : null;
  }

  /** Takes over what changed on GitHub. A new text has not been dealt with, so it opens the comment again. */
  updateExternalComment(commentId: string, next: Pick<DiffComment, "filePath" | "startLine" | "endLine" | "codeSnippet" | "body">): DiffComment {
    this.db
      .prepare(
        `UPDATE diff_comments SET status = CASE WHEN body = @body THEN status ELSE 'open' END,
           resolved_at = CASE WHEN body = @body THEN resolved_at END,
           file_path = @filePath, start_line = @startLine, end_line = @endLine, code_snippet = @codeSnippet, body = @body
         WHERE id = @commentId`
      )
      .run({ ...next, commentId });
    return this.getDiffComment(commentId)!;
  }

  getDiffComment(id: string): DiffComment | null {
    const row = this.db.prepare("SELECT * FROM diff_comments WHERE id = ?").get(id) as DiffCommentRow | undefined;
    return row ? mapDiffComment(row) : null;
  }

  listDiffComments(taskId: string): DiffComment[] {
    const rows = this.db
      .prepare("SELECT * FROM diff_comments WHERE task_id = ? ORDER BY created_at ASC, id ASC")
      .all(taskId) as DiffCommentRow[];
    return rows.map(mapDiffComment);
  }

  setDiffCommentRun(commentId: string, runId: string): DiffComment | null {
    this.db.prepare("UPDATE diff_comments SET triggered_run_id = ? WHERE id = ?").run(runId, commentId);
    return this.getDiffComment(commentId);
  }

  findDiffCommentByRunId(runId: string): DiffComment | null {
    const row = this.db
      .prepare("SELECT * FROM diff_comments WHERE triggered_run_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(runId) as DiffCommentRow | undefined;
    return row ? mapDiffComment(row) : null;
  }

  updateDiffCommentStatus(commentId: string, status: DiffCommentStatus): DiffComment | null {
    const resolvedAt = status === "resolved" ? new Date().toISOString() : null;
    this.db
      .prepare("UPDATE diff_comments SET status = ?, resolved_at = ? WHERE id = ?")
      .run(status, resolvedAt, commentId);
    return this.getDiffComment(commentId);
  }

  listWorkspaces(): Workspace[] {
    const rows = this.db.prepare("SELECT * FROM workspaces ORDER BY created_at DESC").all() as WorkspaceRow[];
    return rows.map(mapWorkspace);
  }

  getWorkspace(id: string): Workspace | null {
    const row = this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as WorkspaceRow | undefined;
    return row ? mapWorkspace(row) : null;
  }

  getTaskWorkspace(task: Task): Workspace | null {
    const workspace = this.getWorkspace(task.workspaceId);
    return workspace && { ...workspace, mainBranch: task.baseBranch ?? workspace.mainBranch };
  }

  createTask(input: {
    workspaceId: string;
    baseBranch?: string;
    prompt: string;
    profile?: TaskProfileId;
    permissionMode?: PermissionMode;
    chatSessionId?: string | null;
    dependsOn?: string[];
    specArtifactId?: string | null;
    parentCheckpointId?: string | null;
    issueNumber?: number | null;
    pullRequest?: { number: number; url: string; headBranch: string; headOid: string };
    selection?: ModelSelection;
    dispatchTurnId?: string;
    dispatchKey?: string;
    queuedStart?: QueuedStart;
  }): Task {
    if (input.chatSessionId && this.deletingChats.has(input.chatSessionId)) {
      throw Object.assign(new Error("This chat is being deleted."), { code: "CONFLICT" });
    }
    const now = new Date().toISOString();
    const id = `task_${crypto.randomUUID().slice(0, 8)}`;
    const selection = ModelSelectionSchema.optional().parse(input.selection);
    this.db
      .prepare(
        `INSERT INTO tasks (id, workspace_id, prompt, profile, status, chat_session_id, depends_on_json,
          spec_artifact_id, parent_checkpoint_id, issue_number, selection_state_json, dispatch_turn_id, dispatch_key,
          queued_start_json, permission_mode, created_at, updated_at, pr_number, pr_url, pr_head_branch, pr_head_oid, base_branch)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, (SELECT main_branch FROM workspaces WHERE id = ?)))`
      )
      .run(id, input.workspaceId, input.prompt, input.profile ?? "quick_fix", input.chatSessionId ?? null,
        JSON.stringify(input.dependsOn ?? []), input.specArtifactId ?? null, input.parentCheckpointId ?? null,
        input.issueNumber ?? null, selection ? JSON.stringify(initialSelectionState(selection)) : null,
        input.dispatchTurnId ?? null, input.dispatchKey ?? null,
        input.queuedStart ? serializeQueuedStart(input.queuedStart) : null, input.permissionMode ?? "auto_edit", now, now,
        input.pullRequest?.number ?? null, input.pullRequest?.url ?? null,
        input.pullRequest?.headBranch ?? null, input.pullRequest?.headOid ?? null, input.baseBranch ?? null, input.workspaceId);
    return this.getTask(id)!;
  }

  private selectTasks(where: string, orderBy: string, ...params: string[]): Task[] {
    const rows = this.db.prepare(`
      SELECT t.*, COUNT(r.id) AS run_count,
        COALESCE(SUM(CASE WHEN r.handoff_from_run_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS handoff_count
      FROM tasks t LEFT JOIN task_runs r ON r.task_id = t.id
      ${where} GROUP BY t.id ORDER BY ${orderBy}
    `).all(...params) as TaskRow[];
    return rows.map(mapTask);
  }

  listTasks(): Task[] {
    return this.selectTasks("", "t.created_at DESC");
  }

  getTask(id: string): Task | null {
    return this.selectTasks("WHERE t.id = ?", "t.id", id)[0] ?? null;
  }

  appendTaskPrompt(id: string, note: string): void {
    const result = this.db.prepare("UPDATE tasks SET prompt = prompt || ?, updated_at = ? WHERE id = ? AND status = 'queued'")
      .run(`\n\nAdditional instruction:\n${note}`, new Date().toISOString(), id);
    if (!result.changes) throw Object.assign(new Error("The task already moved on. Send the note again."), { code: "CONFLICT" });
  }

  listQueuedDagTasks(): Task[] {
    return this.selectTasks("WHERE t.status = 'queued' AND t.spec_artifact_id IS NOT NULL", "t.created_at ASC, t.rowid ASC");
  }

  listQueuedStarts(workspaceId: string): Task[] {
    return this.selectTasks("WHERE t.workspace_id = ? AND t.status = 'queued' AND t.queued_start_json IS NOT NULL",
      "t.created_at ASC, t.rowid ASC", workspaceId);
  }

  attachmentReferenceTexts(): { workspaceId: string; text: string }[] {
    // all(), not iterate(): an unread iterator leaves the connection busy.
    return this.db.prepare(`
      WITH unfinished AS (SELECT workspace_id, prompt, continuation_json FROM tasks WHERE status NOT IN ('done', 'failed'))
      SELECT workspace_id AS workspaceId, prompt AS text FROM unfinished WHERE instr(prompt, '@attachment:') > 0
      UNION ALL
      SELECT t.workspace_id, note.value FROM unfinished t,
        json_each(CASE WHEN json_valid(t.continuation_json) THEN t.continuation_json END, '$.instructions') note
      WHERE note.type = 'text' AND instr(note.value, '@attachment:') > 0
      UNION ALL
      SELECT c.workspace_id, m.content FROM chat_messages m JOIN chat_sessions c ON c.id = m.chat_session_id
      WHERE instr(m.content, '@attachment:') > 0
      UNION ALL
      SELECT workspace_id, json_extract(queued_json, '$.content') FROM chat_sessions WHERE instr(queued_json, '@attachment:') > 0
    `).all() as { workspaceId: string; text: string }[];
  }

  listMergeQueued(workspaceId: string): Task[] {
    return this.selectTasks(
      "WHERE t.workspace_id = ? AND t.merge_queued_at IS NOT NULL",
      "t.merge_queued_at ASC, t.rowid ASC",
      workspaceId
    );
  }

  updateTaskDependsOn(id: string, dependsOn: string[]): Task | null {
    this.db
      .prepare("UPDATE tasks SET depends_on_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(dependsOn), new Date().toISOString(), id);
    return this.getTask(id);
  }

  setTaskPermissionMode(id: string, permissionMode: PermissionMode): Task | null {
    this.db
      .prepare("UPDATE tasks SET permission_mode = ?, updated_at = ? WHERE id = ?")
      .run(permissionMode, new Date().toISOString(), id);
    return this.getTask(id);
  }

  setTaskPortBase(id: string, portBase: number | null): Task | null {
    this.db
      .prepare("UPDATE tasks SET port_base = ?, updated_at = ? WHERE id = ?")
      .run(portBase, new Date().toISOString(), id);
    return this.getTask(id);
  }

  listPortBases(): number[] {
    return this.db.prepare("SELECT port_base FROM tasks WHERE port_base IS NOT NULL").pluck().all() as number[];
  }

  setMergeQueuedAt(id: string, mergeQueuedAt: string | null): Task | null {
    this.db
      .prepare("UPDATE tasks SET merge_queued_at = ?, updated_at = ? WHERE id = ?")
      .run(mergeQueuedAt, new Date().toISOString(), id);
    return this.getTask(id);
  }

  setTaskFailure(id: string, failure: TaskFailure | null): void {
    this.db.prepare("UPDATE tasks SET failure_json = ?, updated_at = ? WHERE id = ?")
      .run(failure && JSON.stringify(failure), new Date().toISOString(), id);
  }

  setTaskDenied(id: string, denied: TaskDenied | null): void {
    this.db.prepare("UPDATE tasks SET denied_json = ? WHERE id = ?").run(denied && JSON.stringify(denied), id);
  }

  setTaskRanWith(id: string, ranWith: RanWith): void {
    this.db.prepare("UPDATE tasks SET ran_with_json = ? WHERE id = ?").run(JSON.stringify(ranWith), id);
  }

  setTaskArchived(id: string, archived: boolean): Task | null {
    const now = new Date().toISOString();
    this.db.prepare("UPDATE tasks SET archived_at = ?, updated_at = ? WHERE id = ?")
      .run(archived ? now : null, now, id);
    return this.getTask(id);
  }

  updateTaskStatus(id: string, status: TaskStatus): Task | null {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE tasks SET status = ?, updated_at = ?,
        archived_at = CASE WHEN ? IN ('done', 'failed') THEN archived_at ELSE NULL END
      WHERE id = ?
    `).run(status, now, status, id);
    return this.getTask(id);
  }

  setTaskPullRequest(id: string, prNumber: number, prUrl: string): Task | null {
    this.db
      .prepare("UPDATE tasks SET pr_number = ?, pr_url = ?, updated_at = ? WHERE id = ?")
      .run(prNumber, prUrl, new Date().toISOString(), id);
    return this.getTask(id);
  }

  getTaskPublishedPrHead(id: string): string | null {
    const row = this.db.prepare("SELECT pr_published_oid FROM tasks WHERE id = ?").get(id) as { pr_published_oid: string | null } | undefined;
    return row?.pr_published_oid ?? null;
  }

  setTaskBranchPushed(id: string, publishedPrHead: string | null = null): void {
    this.db.prepare("UPDATE tasks SET branch_pushed = 1, pr_published_oid = ?, updated_at = ? WHERE id = ?")
      .run(publishedPrHead, new Date().toISOString(), id);
  }

  setTaskWorktree(id: string, worktreePath: string, branchName: string): Task | null {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE tasks SET worktree_path = ?, branch_name = ?, updated_at = ? WHERE id = ?")
      .run(worktreePath, branchName, now, id);
    return this.getTask(id);
  }

  clearTaskWorktree(id: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE tasks SET worktree_path = NULL, branch_name = NULL, updated_at = ? WHERE id = ?")
      .run(now, id);
  }

  createTaskRun(input: {
    selection?: ModelSelection;
    taskId: string;
    provider: string;
    pid: number | null;
    logPath: string;
    membershipId?: string | null;
    handoffFromRunId?: string | null;
    model?: string | null;
    effort?: EffortLevel | null;
  }): TaskRun {
    const startedAt = new Date().toISOString();
    const id = `run_${crypto.randomUUID().slice(0, 8)}`;
    const membershipId = input.membershipId ?? null;
    const handoffFromRunId = input.handoffFromRunId ?? null;
    const model = input.model ?? null;
    const effort = input.effort ?? null;
    const selection = ModelSelectionSchema.optional().parse(input.selection);
    this.db
      .prepare(
        `INSERT INTO task_runs (id, task_id, provider, membership_id, handoff_from_run_id, model, effort, selection_json, status, pid, log_path, exit_code, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, NULL, ?, NULL)`
      )
      .run(id, input.taskId, input.provider, membershipId, handoffFromRunId, model, effort, selection ? JSON.stringify(selection) : null, input.pid, input.logPath, startedAt);
    return {
      id,
      taskId: input.taskId,
      provider: input.provider,
      membershipId,
      externalSessionId: null,
      handoffFromRunId,
      ...(selection && { selection }),
      errorClass: null,
      summary: null,
      status: "running",
      pid: input.pid,
      logPath: input.logPath,
      exitCode: null,
      startedAt,
      endedAt: null,
      model,
      effort
    };
  }

  updateTaskRunPid(runId: string, pid: number): void {
    this.db.prepare("UPDATE task_runs SET pid = ? WHERE id = ?").run(pid, runId);
  }

  setTaskRunHandoff(runId: string, fromRunId: string): void {
    this.db.prepare("UPDATE task_runs SET handoff_from_run_id = ? WHERE id = ?").run(fromRunId, runId);
  }

  updateTaskRunSession(runId: string, externalSessionId: string): void {
    this.db.prepare("UPDATE task_runs SET external_session_id = ? WHERE id = ?").run(externalSessionId, runId);
  }

  getTaskRun(runId: string): TaskRun | null {
    const row = this.db.prepare("SELECT * FROM task_runs WHERE id = ?").get(runId) as TaskRunRow | undefined;
    return row ? mapRun(row) : null;
  }

  listTaskRuns(taskId: string): TaskRun[] {
    const rows = this.db
      .prepare("SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at ASC")
      .all(taskId) as TaskRunRow[];
    return rows.map(mapRun);
  }

  getRunningTaskRuns(): TaskRun[] {
    const rows = this.db.prepare("SELECT * FROM task_runs WHERE status = 'running'").all() as TaskRunRow[];
    return rows.map(mapRun);
  }

  finishTaskRun(
    runId: string,
    status: Exclude<TaskRunStatus, "running">,
    exitCode: number | null,
    opts?: { errorClass?: ErrorClass | null; summary?: string | null }
  ): void {
    const endedAt = new Date().toISOString();
    this.db
      .prepare("UPDATE task_runs SET status = ?, exit_code = ?, error_class = ?, summary = ?, ended_at = ? WHERE id = ?")
      .run(status, exitCode, opts?.errorClass ?? null, opts?.summary ?? null, endedAt, runId);
  }

  upsertProviderState(cfg: ProviderMembershipConfig): void {
    this.db.prepare(`
      INSERT INTO provider_state (membership_id, adapter, label, priority, enabled, concurrency_limit, window_limit)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(membership_id) DO UPDATE SET
        adapter = excluded.adapter,
        label = excluded.label,
        priority = excluded.priority,
        enabled = excluded.enabled,
        concurrency_limit = excluded.concurrency_limit,
        window_limit = excluded.window_limit
    `).run(cfg.id, cfg.adapter, cfg.label, cfg.priority, Number(cfg.enabled), cfg.concurrencyLimit, cfg.windowLimit);
  }

  /** Limits and resume IDs belong to the account bound to this profile home. */
  setProviderHome(membershipId: string, home: string, configuredHome = home, legacyDefaultHome?: string): void {
    const row = this.db.prepare("SELECT codex_home AS home FROM provider_state WHERE membership_id = ?")
      .get(membershipId) as { home: string | null } | undefined;
    // Older rows stored the configured path without resolving symlinks or normalizing Windows case.
    const binding = `v2:${home}`;
    if (!row || row.home === binding) return;
    // v0.6.x stored an empty binding for providers without a Codex home; keep state only if the default profile matches.
    const unbound = row.home === null || row.home === "" ||
      (row.home === "v1:" && (legacyDefaultHome === undefined || home === legacyDefaultHome));
    const oldPath = process.platform === "win32" ? row.home?.toLowerCase() : row.home;
    const baseHome = home.endsWith("::inherited-env") ? home.slice(0, -"::inherited-env".length) : null;
    const sameLegacyV1 = oldPath === `v1:${home}`;
    const sameLegacyInherited = baseHome !== null && (
      oldPath === `v1:${baseHome}` || oldPath === baseHome || oldPath === configuredHome
    );
    this.runInTransaction(() => {
      if (!unbound && !sameLegacyV1 && !sameLegacyInherited && oldPath !== home && oldPath !== configuredHome) {
        this.insights.clearQuota(membershipId);
        this.db.prepare("DELETE FROM quota_notices WHERE account_id = ?").run(membershipId);
        this.db.prepare("UPDATE task_runs SET external_session_id = NULL WHERE membership_id = ? AND external_session_id IS NOT NULL").run(membershipId);
        this.db.prepare("UPDATE chat_sessions SET external_session_id = NULL WHERE membership_id = ? AND external_session_id IS NOT NULL").run(membershipId);
        this.db.prepare(`UPDATE provider_state SET window_count = 0, window_started_at = NULL,
          cooldown_until = NULL, manual_reset_at = NULL,
          last_error = CASE WHEN health_status = 'cooldown' THEN NULL ELSE last_error END,
          health_status = CASE WHEN health_status = 'cooldown' THEN 'unknown' ELSE health_status END
          WHERE membership_id = ?`).run(membershipId);
      }
      this.db.prepare("UPDATE provider_state SET codex_home = ? WHERE membership_id = ?").run(binding, membershipId);
    });
  }

  listProviderStates(): ProviderState[] {
    const rows = this.db.prepare("SELECT * FROM provider_state ORDER BY priority ASC, membership_id ASC").all() as ProviderStateRow[];
    return rows.map((row) => this.withQuota(row));
  }

  getProviderState(membershipId: string): ProviderState | null {
    const row = this.db.prepare("SELECT * FROM provider_state WHERE membership_id = ?").get(membershipId) as ProviderStateRow | undefined;
    return row ? this.withQuota(row) : null;
  }

  updateProviderHealth(membershipId: string, status: ProviderHealthStatus, lastError: string | null): void {
    this.db.prepare("UPDATE provider_state SET health_status = ?, last_error = ?, last_health_check_at = ? WHERE membership_id = ?")
      .run(status, lastError, new Date().toISOString(), membershipId);
  }

  markProviderCooldown(membershipId: string, cooldownUntilIso: string, lastError: string): void {
    this.db.prepare("UPDATE provider_state SET health_status = 'cooldown', cooldown_until = ?, last_error = ? WHERE membership_id = ?")
      .run(cooldownUntilIso, lastError, membershipId);
  }

  markProviderUnavailable(membershipId: string, lastError: string): void {
    this.db
      .prepare("UPDATE provider_state SET health_status = 'unavailable', last_error = ?, last_health_check_at = ? WHERE membership_id = ?")
      .run(lastError, new Date().toISOString(), membershipId);
  }

  resetProviderCooldown(membershipId: string): void {
    this.db.prepare(`
      UPDATE provider_state SET cooldown_until = NULL, manual_reset_at = ?,
        health_status = CASE WHEN health_status = 'cooldown' THEN 'unknown' ELSE health_status END
      WHERE membership_id = ?
    `).run(new Date().toISOString(), membershipId);
  }

  incrementProviderWindow(membershipId: string, windowDurationSec: number): void {
    const now = new Date();
    const cutoff = new Date(now.getTime() - windowDurationSec * 1000).toISOString();
    this.db.prepare(`
      UPDATE provider_state SET
        window_count = CASE WHEN window_started_at IS NULL OR window_started_at <= ? THEN 1 ELSE window_count + 1 END,
        window_started_at = CASE WHEN window_started_at IS NULL OR window_started_at <= ? THEN ? ELSE window_started_at END
      WHERE membership_id = ?
    `).run(cutoff, cutoff, now.toISOString(), membershipId);
  }

  /** Takes back a run that was counted but never started, unless a newer window has begun since. */
  refundProviderWindow(membershipId: string, windowStartedAt: string): void {
    this.db.prepare(
      "UPDATE provider_state SET window_count = window_count - 1 WHERE membership_id = ? AND window_started_at = ? AND window_count > 0"
    ).run(membershipId, windowStartedAt);
  }

  createInboxItem(input: {
    taskId: string;
    runId?: string | null;
    kind: InboxItemKind;
    title: string;
    detail: string;
    payload?: Record<string, unknown>;
  }): InboxItem {
    const id = `inb_${crypto.randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const runId = input.runId ?? null;
    const payload = input.payload ?? {};
    this.db.prepare(
      `INSERT INTO inbox_items (id, task_id, run_id, kind, status, title, detail, payload_json, resolution_note, created_at, resolved_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, NULL, ?, NULL)`
    ).run(id, input.taskId, runId, input.kind, input.title, input.detail, JSON.stringify(payload), createdAt);
    return {
      id,
      taskId: input.taskId,
      runId,
      kind: input.kind,
      status: "pending",
      title: input.title,
      detail: input.detail,
      payload,
      resolutionNote: null,
      createdAt,
      resolvedAt: null
    };
  }

  getInboxItem(id: string): InboxItem | null {
    const row = this.db.prepare("SELECT * FROM inbox_items WHERE id = ?").get(id) as InboxItemRow | undefined;
    return row ? mapInboxItem(row) : null;
  }

  listInboxItems(opts?: { status?: InboxItemStatus; taskId?: string }): InboxItem[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (opts?.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts?.taskId) {
      clauses.push("task_id = ?");
      params.push(opts.taskId);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM inbox_items${where} ORDER BY created_at ASC, id ASC`).all(...params) as InboxItemRow[];
    return rows.map(mapInboxItem);
  }

  resolveInboxItem(id: string, status: ResolveInboxInput["decision"], resolutionNote?: string): InboxItem | null {
    const resolvedAt = new Date().toISOString();
    this.db.prepare(
      "UPDATE inbox_items SET status = ?, resolution_note = ?, resolved_at = ? WHERE id = ? AND status = 'pending'"
    ).run(status, resolutionNote ?? null, resolvedAt, id);
    return this.getInboxItem(id);
  }

  createArtifact(input: {
    taskId: string | null;
    workspaceId?: string;
    runId?: string | null;
    kind: ArtifactKind;
    title: string;
    payload: Record<string, unknown>;
  }): Artifact {
    const id = `art_${crypto.randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const runId = input.runId ?? null;
    const taskWorkspaceId = input.taskId ? this.getTask(input.taskId)?.workspaceId : undefined;
    const workspaceId = input.workspaceId ?? taskWorkspaceId;
    if (!workspaceId) throw new Error("Artifact needs a workspaceId or an existing taskId");
    if (taskWorkspaceId && taskWorkspaceId !== workspaceId) throw new Error(`Task ${input.taskId} belongs to another workspace`);
    this.db.prepare(
      "INSERT INTO artifacts (id, workspace_id, task_id, run_id, kind, title, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(id, workspaceId, input.taskId, runId, input.kind, input.title, JSON.stringify(input.payload), createdAt);
    return {
      id,
      workspaceId,
      taskId: input.taskId,
      runId,
      kind: input.kind,
      title: input.title,
      payload: input.payload,
      createdAt
    };
  }

  getArtifact(id: string): Artifact | null {
    const row = this.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as ArtifactRow | undefined;
    return row ? mapArtifact(row) : null;
  }

  updateArtifactPayload(id: string, payload: Record<string, unknown>): Artifact | null {
    this.db.prepare("UPDATE artifacts SET payload_json = ? WHERE id = ?").run(JSON.stringify(payload), id);
    return this.getArtifact(id);
  }

  listSpecArtifacts(workspaceId: string): Artifact[] {
    const rows = this.db
      .prepare("SELECT * FROM artifacts WHERE workspace_id = ? AND kind = 'spec' ORDER BY created_at ASC, rowid ASC")
      .all(workspaceId) as ArtifactRow[];
    return rows.map(mapArtifact);
  }

  listArtifactsByTask(taskId: string): Artifact[] {
    const rows = this.db.prepare("SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at ASC, id ASC").all(taskId) as ArtifactRow[];
    return rows.map(mapArtifact);
  }

  appendEvent(input: {
    taskId: string;
    runId: string | null;
    type: EventType;
    payload: Record<string, unknown>;
    logOffset: number | null;
  }): Event {
    const createdAt = new Date().toISOString();
    const res = this.db
      .prepare(
        "INSERT INTO events (task_id, run_id, type, payload_json, log_offset, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(input.taskId, input.runId, input.type, JSON.stringify(input.payload), input.logOffset, createdAt);
    return {
      id: Number(res.lastInsertRowid),
      taskId: input.taskId,
      runId: input.runId,
      type: input.type,
      payload: input.payload,
      logOffset: input.logOffset,
      createdAt
    };
  }

  listEventsByTask(taskId: string): Event[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE task_id = ? ORDER BY id ASC")
      .all(taskId) as EventRow[];
    return rows.map(mapEvent);
  }

  createMemoryItem(input: Omit<CreateMemoryInput, "tags"> & { workspaceId: string; tags?: string[] }): MemoryItem {
    const id = `mem_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const tags = input.tags ?? [];
    const sourceTaskId = input.sourceTaskId ?? null;
    this.db
      .prepare(
        `INSERT INTO memory_items (id, workspace_id, kind, title, content, tags_json, status, superseded_by, source_task_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?)`
      )
      .run(id, input.workspaceId, input.kind, input.title, input.content, JSON.stringify(tags), sourceTaskId, now, now);
    return {
      id,
      workspaceId: input.workspaceId,
      kind: input.kind,
      title: input.title,
      content: input.content,
      tags,
      status: "active",
      supersededBy: null,
      sourceTaskId,
      createdAt: now,
      updatedAt: now
    };
  }

  getMemoryItem(id: string): MemoryItem | null {
    const row = this.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id) as MemoryItemRow | undefined;
    return row ? mapMemoryItem(row) : null;
  }

  listMemoryItems(workspaceId: string, opts: MemoryQueryOptions = {}): MemoryItem[] {
    const kind = opts.kind ?? null;
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_items
         WHERE workspace_id = ? AND (? = 1 OR status = 'active') AND (? IS NULL OR kind = ?)
         ORDER BY updated_at DESC, rowid DESC LIMIT ?`
      )
      .all(workspaceId, Number(opts.includeSuperseded ?? false), kind, kind, opts.limit ?? 50) as MemoryItemRow[];
    return rows.map(mapMemoryItem);
  }

  searchMemoryItems(workspaceId: string, query: string, opts: MemoryQueryOptions = {}): MemoryItem[] {
    const match = escapeFtsQuery(query);
    const limit = opts.limit ?? 20;
    if (!match) return query.trim() ? [] : this.listMemoryItems(workspaceId, { ...opts, limit });
    const kind = opts.kind ?? null;
    const rows = this.db
      .prepare(
        `SELECT m.*
         FROM memory_items_fts
         JOIN memory_items m ON m.rowid = memory_items_fts.rowid
         WHERE memory_items_fts MATCH ?
           AND m.workspace_id = ?
           AND (? = 1 OR m.status = 'active')
           AND (? IS NULL OR m.kind = ?)
         ORDER BY bm25(memory_items_fts), m.updated_at DESC
         LIMIT ?`
      )
      .all(match, workspaceId, Number(opts.includeSuperseded ?? false), kind, kind, limit) as MemoryItemRow[];
    return rows.map(mapMemoryItem);
  }

  supersedeMemoryItem(
    oldId: string,
    input: Omit<SupersedeMemoryInput, "tags"> & { tags?: string[] }
  ): { superseded: MemoryItem; replacement: MemoryItem } {
    return this.runInTransaction(() => {
      const old = this.getMemoryItem(oldId);
      if (!old) throw new Error(`Memory item not found: ${oldId}`);
      if (old.status === "superseded") throw new Error(`Memory item already superseded: ${oldId}`);
      const replacement = this.createMemoryItem({
        ...input,
        workspaceId: old.workspaceId,
        kind: input.kind ?? old.kind
      });
      const updatedAt = replacement.createdAt;
      this.db
        .prepare("UPDATE memory_items SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?")
        .run(replacement.id, updatedAt, oldId);
      const superseded: MemoryItem = { ...old, status: "superseded", supersededBy: replacement.id, updatedAt };
      return { superseded, replacement };
    });
  }

  createChatSession(input: {
    workspaceId: string;
    branchedFromChatId?: string | null;
    title?: string;
    membershipId?: string | null;
    adapter?: string | null;
    model?: string | null;
    effort?: EffortLevel | null;
    autoWake?: boolean;
    leadSelection?: ModelSelection;
    workerSelection?: ModelSelection;
  }): ChatSession {
    const now = new Date().toISOString();
    const id = `chat_${crypto.randomUUID().slice(0, 8)}`;
    const lead = ModelSelectionSchema.optional().parse(input.leadSelection);
    const worker = ModelSelectionSchema.optional().parse(input.workerSelection);
    this.db
      .prepare(
        `INSERT INTO chat_sessions (id, workspace_id, title, membership_id, adapter, model, effort, auto_wake,
          lead_state_json, worker_selection_json, branched_from_chat_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?)`
      )
      .run(
        id, input.workspaceId, input.title ?? "New Chat", input.membershipId ?? null, input.adapter ?? null,
        input.model ?? null, input.effort ?? null, Number(input.autoWake ?? false),
        lead ? JSON.stringify(initialSelectionState(lead)) : null, worker ? JSON.stringify(worker) : null,
        input.branchedFromChatId ?? null, now, now
      );
    return this.getChatSession(id)!;
  }

  getChatSession(id: string): ChatSession | null {
    const row = this.db.prepare("SELECT * FROM chat_sessions WHERE id = ?").get(id) as ChatSessionRow | undefined;
    return row ? mapChatSession(row) : null;
  }

  listChatSessions(workspaceId: string): ChatSession[] {
    const rows = this.db
      .prepare("SELECT * FROM chat_sessions WHERE workspace_id = ? ORDER BY updated_at DESC, rowid DESC")
      .all(workspaceId) as ChatSessionRow[];
    return rows.map(mapChatSession);
  }

  // `undefined` leaves a column untouched; `null` clears it.
  updateChatSession(id: string, patch: ChatSessionPatch): ChatSession | null {
    const sets = ["updated_at = ?"];
    const params: (string | number | null)[] = [new Date().toISOString()];
    for (const key of Object.keys(CHAT_SESSION_COLUMNS) as (keyof ChatSessionPatch)[]) {
      const value = patch[key];
      if (value === undefined) continue;
      sets.push(`${CHAT_SESSION_COLUMNS[key]} = ?`);
      params.push(typeof value === "boolean" ? Number(value)
        : value !== null && typeof value === "object" ? JSON.stringify(value) : value);
    }
    this.db.prepare(`UPDATE chat_sessions SET ${sets.join(", ")} WHERE id = ?`).run(...params, id);
    return this.getChatSession(id);
  }

  getRunningChatSessions(): ChatSession[] {
    const rows = this.db.prepare("SELECT * FROM chat_sessions WHERE status = 'running'").all() as ChatSessionRow[];
    return rows.map(mapChatSession);
  }

  createChatMessage(input: {
    chatSessionId: string;
    role: ChatMessageRole;
    content: string;
    linkedTaskIds?: string[];
    membershipId?: string | null;
  }): ChatMessage {
    const message: ChatMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      chatSessionId: input.chatSessionId,
      role: input.role,
      content: input.content,
      linkedTaskIds: input.linkedTaskIds ?? [],
      membershipId: input.membershipId ?? null,
      createdAt: new Date().toISOString()
    };
    this.insertChatMessage(message);
    return message;
  }

  copyChatMessages(toChatId: string, messages: ChatMessage[]): void {
    this.runInTransaction(() => {
      for (const message of messages) {
        this.insertChatMessage({
          ...message,
          id: `msg_${crypto.randomUUID().slice(0, 8)}`,
          chatSessionId: toChatId,
          linkedTaskIds: []
        });
      }
    });
  }

  private insertChatMessage(message: ChatMessage): void {
    this.db
      .prepare(
        "INSERT INTO chat_messages (id, chat_session_id, role, content, linked_task_ids_json, membership_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        message.id,
        message.chatSessionId,
        message.role,
        message.content,
        JSON.stringify(message.linkedTaskIds),
        message.membershipId,
        message.createdAt
      );
  }

  listChatMessages(chatSessionId: string): ChatMessage[] {
    // Ids are random, so rowid breaks same-millisecond ties in insertion order.
    const rows = this.db
      .prepare("SELECT * FROM chat_messages WHERE chat_session_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(chatSessionId) as ChatMessageRow[];
    return rows.map(mapChatMessage);
  }

  listTasksByChatSession(chatSessionId: string): Task[] {
    return this.selectTasks("WHERE t.chat_session_id = ?", "t.created_at ASC, t.rowid ASC", chatSessionId);
  }

  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}
