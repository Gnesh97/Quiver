import { useCallback, useEffect, useRef, useState } from "react";
import { serialSaves } from "../lib/serial-saves";
import { checksSummary } from "../lib/checks";
import { EvidenceBundlePayloadSchema, selectionSchema, WsServerMessageSchema } from "@acp/shared";
import type { Artifact, AttachedFolderInput, BranchRebaseStatus, ChatSession, CreateChatSessionInput, CreateDiffCommentInput, CreateMemoryInput, CreateSpecInput, CreateTaskInput, DeleteInput, DiffComment, DryRunPreview, Event, InboxItem, IssueSelection, MemoryItem, ModelCatalog, ModelSelection, PlaybookSuggestion, ProviderState, SavePlaybookInput, SkillRef, SkillSummary, Task, TaskProfileId, UpdateChatSessionInput, Workspace } from "@acp/shared";
import type { CheckProposal, QuotaNoticeView, SetupInput, SpecPayload, WsServerMessage } from "@acp/shared";
import type { UpdateVaultConfigInput, VaultConfig, VaultSyncRecord } from "@acp/shared";
import { daemonApi, RequestError, type DaemonConnection } from "../api";
import { toast } from "sonner";
import type { MemoryFilter } from "../components/MemoryPanel";
import { pendingQuota } from "../lib/approvals";
import { clearSent, draftKey, moveDraft, queuedNoteProblem } from "../lib/composer";
import { mergeRunLogs, type LogLine } from "../lib/log-merge";
import { taskNotices, upsertEvent } from "../lib/notices";
import { forget, notificationFor, remember, type SeenStatuses } from "../lib/notification-events";
import { taskInput } from "../lib/plan";
import { moveSkills, removeSkills } from "../lib/skill-input";
import { upsertSpec } from "../lib/spec";
import { upsertVaultSync } from "../lib/vault";
import { parentDir, pickFolder } from "../lib/folder-picker";
import { taskInWorkspace } from "../lib/view";
import type { ChatStore } from "./useChats";
import { useSkillInstalls } from "./useSkillInstalls";
import { liveTasks, mergeMessages, mergeQuotaNotices, upsertById, upsertChatSession, upsertComment, upsertInboxItem, upsertProvider, upsertQuotaNotice, upsertTask, withoutId, withoutKey, type TaskDetail } from "./upsert";

// A delayed list or action response can arrive after a live result.
const checkProgress = { pending: 0, running: 1, completed: 2, failed: 2, dismissed: 2 };

function upsertCheck(checks: CheckProposal[], check: CheckProposal) {
  const current = checks.find((item) => item.id === check.id);
  if (current && checkProgress[current.status] > checkProgress[check.status]) return checks;
  return upsertById(checks, check);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function vaultUnavailable(error: unknown): boolean {
  return error instanceof RequestError && (error.status === 404 || error.status === 503);
}

/** A short confirmation that goes away by itself. */
function saved(message: string) {
  toast.success(message, { duration: 3000 });
}

const emptyMemoryFilter: MemoryFilter = { q: "", includeSuperseded: false };
const autoSelection: ModelSelection = { mode: "auto" };
type ChatChoices = Pick<CreateChatSessionInput, "leadSelection" | "workerSelection">;
type SpecChoices = Pick<CreateSpecInput, "selection" | "chatSessionId">;
type QuotaTarget = { kind: "chat" | "task" | "spec"; id: string };

export interface DaemonOptions {
  onRemoved: () => void;
  /** The selected task is about to change. */
  onTaskChange: () => void;
  /** The first load found no project. */
  onNoWorkspace: () => void;
}

export function useDaemon(chatStore: ChatStore, options: DaemonOptions) {
  const { chats, setChats, selectedChatId, setSelectedChatId, setMessagesByChat, setStreamingByChat, updateChatSession: storeChat, addChatMessage, drafts, setDrafts, skillChips, setSkillChips } = chatStore;
  const removal = useRef({ removeTask, removeChat });
  removal.current = { removeTask, removeChat };
  const chatSaves = useRef(serialSaves());
  const onTaskChangeRef = useRef(options.onTaskChange);
  onTaskChangeRef.current = options.onTaskChange;
  const onNoWorkspaceRef = useRef(options.onNoWorkspace);
  onNoWorkspaceRef.current = options.onNoWorkspace;

  const [conn, setConn] = useState<DaemonConnection | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [savingMainBranch, setSavingMainBranch] = useState(false);
  const [savingAttachedFolders, setSavingAttachedFolders] = useState(false);
  const [attachedFoldersError, setAttachedFoldersError] = useState<string | null>(null);
  const clearAttachedFoldersError = useCallback(() => setAttachedFoldersError(null), []);
  const [vaultConfig, setVaultConfig] = useState<VaultConfig | null>(null);
  const vaultConfigRevisionRef = useRef(0);
  const [savingVaultConfig, setSavingVaultConfig] = useState(false);
  const [vaultConfigError, setVaultConfigError] = useState<string | null>(null);
  const [savingWorkspaceVault, setSavingWorkspaceVault] = useState(false);
  const [workspaceVaultError, setWorkspaceVaultError] = useState<string | null>(null);
  const [vaultSyncsByWs, setVaultSyncsByWs] = useState<Record<string, VaultSyncRecord[]>>({});
  const vaultSyncsRef = useRef(vaultSyncsByWs);
  const [vaultSyncBusy, setVaultSyncBusy] = useState(false);
  const vaultSyncPendingRef = useRef(false);
  const [vaultSyncError, setVaultSyncError] = useState<string | null>(null);
  const clearVaultConfigError = useCallback(() => setVaultConfigError(null), []);
  const clearWorkspaceVaultError = useCallback(() => setWorkspaceVaultError(null), []);
  const clearVaultSyncError = useCallback(() => setVaultSyncError(null), []);
  const upsertSync = useCallback((sync: VaultSyncRecord) => {
    setVaultSyncsByWs((prev) => ({ ...prev, [sync.workspaceId]: upsertVaultSync(prev[sync.workspaceId] ?? [], sync) }));
  }, []);
  const [tasks, storeTasks] = useState<Task[]>([]);
  const [providers, setProviders] = useState<ProviderState[]>([]);
  const [modelCatalog, setModelCatalog] = useState<ModelCatalog>([]);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [liveRevision, setLiveRevision] = useState(0);
  const [quotaNotices, setQuotaNotices] = useState<QuotaNoticeView[]>([]);
  const quotaLiveUpdatesRef = useRef<QuotaNoticeView[] | null>(null);
  const quotaRequestsRef = useRef(new Set<string>());
  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  const [resolvingInboxId, setResolvingInboxId] = useState<string | null>(null);
  const [verificationFailure, setVerificationFailure] = useState<{ workspace: string } | null>(null);
  const [verifyingTaskId, setVerifyingTaskId] = useState<string | null>(null);
  const [checksByChat, setChecksByChat] = useState<Record<string, CheckProposal[]>>({});
  const checkUpdatesRef = useRef<Record<string, Record<string, number>>>({});
  const [runningCheckId, setRunningCheckId] = useState<string | null>(null);
  const [selectedWs, setSelectedWs] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const selectedWsRef = useRef("");
  const selectedTaskIdRef = useRef<string | null>(null);
  const selectedChatIdRef = useRef<string | null>(null);
  const seenStatusesRef = useRef<SeenStatuses>(new Map());
  const hydratedRef = useRef(false);
  const workspacesRef = useRef<Workspace[]>([]);
  const taskUpdatesRef = useRef<Record<string, number>>({});
  const chatUpdatesRef = useRef<Record<string, number>>({});
  const deletedTaskIdsRef = useRef(new Set<string>());
  const deletedChatIdsRef = useRef(new Set<string>());
  const setTasks = useCallback((update: React.SetStateAction<Task[]>) => {
    storeTasks((prev) => liveTasks(typeof update === "function" ? update(prev) : update,
      deletedTaskIdsRef.current, deletedChatIdsRef.current));
  }, []);
  const updateChatSession = useCallback((chat: Parameters<typeof storeChat>[0]) => {
    if (!deletedChatIdsRef.current.has(chat.id)) storeChat(chat);
  }, [storeChat]);
  const nextOffsetByRunRef = useRef<Record<string, number>>({});
  const [profile, setProfile] = useState<TaskProfileId>("quick_fix");
  const [logsByRun, setLogsByRun] = useState<Record<string, LogLine[]>>({});
  const [observedRunsByTask, setObservedRunsByTask] = useState<Record<string, string[]>>({});
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  // Preserve live updates that arrive before the selected task's detail response.
  const detailUpdatesRef = useRef<{ inboxItems: InboxItem[]; artifacts: Artifact[]; events: Event[] }>({ inboxItems: [], artifacts: [], events: [] });
  const [preview, setPreview] = useState<{ input: CreateTaskInput; result: DryRunPreview; revision: number } | null>(null);
  const previewRevisionRef = useRef(0);
  const [taskSelectionsByWorkspace, setTaskSelectionsByWorkspace] = useState<Record<string, ModelSelection>>({});
  const [previewing, setPreviewing] = useState(false);
  const [syncingConfig, setSyncingConfig] = useState(false);
  const [savingSetup, setSavingSetup] = useState(false);
  const [starting, setStarting] = useState(false);
  const steeringRequestsRef = useRef(new Set<string>());
  const [steeringTaskIds, setSteeringTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const steeringTaskId = selectedTaskId && steeringTaskIds.has(selectedTaskId) ? selectedTaskId : null;
  const [submittingComment, setSubmittingComment] = useState(false);
  const [failure, setFailure] = useState<{ message: string; setupWorkspaceId?: string } | null>(null);
  const error = failure?.message ?? null;
  const setupErrorWorkspaceId = failure?.setupWorkspaceId;
  const setError = useCallback((message: string | null, setupWorkspaceId?: string) => {
    setFailure(message === null ? null : { message, setupWorkspaceId });
  }, []);
  const [checkingHealth, setCheckingHealth] = useState(false);
  const [detailFailed, setDetailFailed] = useState<string | null>(null);
  const [detailRevision, setDetailRevision] = useState(0);

  function reloadDetail() {
    setDetailRevision((revision) => revision + 1);
  }
  const [memory, setMemory] = useState<{ workspaceId: string; items: MemoryItem[] }>({ workspaceId: "", items: [] });
  const [memoryFilter, setMemoryFilter] = useState<MemoryFilter>(emptyMemoryFilter);
  const [memoryRevision, setMemoryRevision] = useState(0);
  const [problems, setProblems] = useState<{ workspaceId: string; items: PlaybookSuggestion[] }>({ workspaceId: "", items: [] });
  const [problemsRevision, setProblemsRevision] = useState(0);
  const [skillList, setSkillList] = useState<{ workspaceId: string; items: SkillSummary[] } | null>(null);
  const [skillsRevision, setSkillsRevision] = useState(0);
  /** Reads the skills again wherever they are shown: on the Skills page and in the composer. */
  const refreshSkills = useCallback(() => setSkillsRevision((revision) => revision + 1), []);
  const skillInstalls = useSkillInstalls(conn, skillsRevision, setError);
  const { upsert: updateInstall } = skillInstalls;
  const [specs, setSpecs] = useState<Artifact[]>([]);
  const specUpdatesRef = useRef<Record<string, number>>({});
  const [resolutionsBySpec, setResolutionsBySpec] = useState<Record<string, Record<string, string>>>({});
  const [enqueuingTaskId, setEnqueuingTaskId] = useState<string | null>(null);
  const [rebaseStatus, setRebaseStatus] = useState<Record<string, BranchRebaseStatus>>({});
  const [publishingTaskId, setPublishingTaskId] = useState<string | null>(null);
  const [fetchingComments, setFetchingComments] = useState(false);
  const [updatingTaskId, setUpdatingTaskId] = useState<string | null>(null);

  // Kept per project and per task, so a switch cannot send text somewhere else.
  workspacesRef.current = workspaces;
  vaultSyncsRef.current = vaultSyncsByWs;
  selectedWsRef.current = selectedWs;
  selectedChatIdRef.current = selectedChatId;
  const promptKey = draftKey({ mode: "newTask", workspaceId: selectedWs });
  const noteKey = selectedTaskId ? draftKey({ mode: "guide", taskId: selectedTaskId, workspaceId: selectedWs }) : null;
  const prompt = drafts[promptKey] ?? "";
  const setPrompt = (text: string) => setDrafts((prev) => ({ ...prev, [promptKey]: text }));
  const instruction = noteKey ? drafts[noteKey] ?? "" : "";
  const setInstruction = (text: string) => {
    if (noteKey) setDrafts((prev) => ({ ...prev, [noteKey]: text }));
  };
  const workspaceChats = chats.filter((chat) => chat.workspaceId === selectedWs)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const activeChat = workspaceChats.find((chat) => chat.id === selectedChatId);
  const activeChecks = activeChat ? checksByChat[activeChat.id] ?? [] : [];
  const activeTask = tasks.find((task) => task.id === selectedTaskId);
  // A new object after every config sync.
  const activeTaskWorkspace = workspaces.find((workspace) => workspace.id === activeTask?.workspaceId);
  const activeDetail = detail?.task.id === selectedTaskId ? detail : null;
  const detailRuns = activeDetail?.runs;
  const observedRunIds = selectedTaskId ? observedRunsByTask[selectedTaskId] : undefined;
  const runIds = [...new Set([...(detailRuns?.map((run) => run.id) ?? []), ...(observedRunIds ?? [])])];
  const worktreePath = activeTask ? activeTask.worktreePath : activeDetail?.task.worktreePath;
  const canOpenWorktree = Boolean(worktreePath);
  const canVerify = Boolean(conn && canOpenWorktree && activeTask &&
    !["queued", "running", "verifying"].includes(activeTask.status) && !verifyingTaskId &&
    !inboxItems.some((item) => item.taskId === selectedTaskId && item.status === "pending" && item.kind !== "verification_failed"));

  const selectTask = useCallback((taskId: string | null) => {
    if (taskId && deletedTaskIdsRef.current.has(taskId)) return;
    if (selectedTaskIdRef.current !== taskId) {
      onTaskChangeRef.current();
      detailUpdatesRef.current = { inboxItems: [], artifacts: [], events: [] };
    }
    selectedTaskIdRef.current = taskId;
    setSelectedTaskId(taskId);
  }, []);

  const updateInbox = useCallback((item: InboxItem) => {
    if (deletedTaskIdsRef.current.has(item.taskId)) return;
    setInboxItems((prev) => upsertInboxItem(prev, item));
    if (item.taskId !== selectedTaskIdRef.current) return;
    detailUpdatesRef.current = {
      ...detailUpdatesRef.current,
      inboxItems: upsertInboxItem(detailUpdatesRef.current.inboxItems, item)
    };
    setDetail((prev) => prev?.task.id === item.taskId
      ? { ...prev, inboxItems: upsertInboxItem(prev.inboxItems, item) }
      : prev);
  }, []);

  const updateQuotaNotice = useCallback((notice: QuotaNoticeView) => {
    quotaLiveUpdatesRef.current?.push(notice);
    setQuotaNotices((prev) => upsertQuotaNotice(prev, notice));
  }, []);

  const updateSpec = useCallback((spec: Artifact) => {
    specUpdatesRef.current[spec.id] = (specUpdatesRef.current[spec.id] ?? 0) + 1;
    setSpecs((prev) => upsertSpec(prev, spec));
  }, []);

  const updateArtifact = useCallback((artifact: Artifact) => {
    // Taskless artifacts (specs) must not match an empty selection.
    if (artifact.taskId === null || artifact.taskId !== selectedTaskIdRef.current) return;
    detailUpdatesRef.current = {
      ...detailUpdatesRef.current,
      artifacts: upsertById(detailUpdatesRef.current.artifacts, artifact)
    };
    setDetail((prev) => prev?.task.id === artifact.taskId
      ? { ...prev, artifacts: upsertById(prev.artifacts, artifact) }
      : prev);
  }, []);

  const addNotice = useCallback((event: Event) => {
    if (event.taskId !== selectedTaskIdRef.current ||
        (event.type !== "run.steered" && event.type !== "run.handoff" && event.type !== "run.denied" && taskNotices([event]).length === 0)) return;
    detailUpdatesRef.current = { ...detailUpdatesRef.current, events: upsertEvent(detailUpdatesRef.current.events, event) };
    setDetail((prev) => prev?.task.id === event.taskId ? { ...prev, events: upsertEvent(prev.events, event) } : prev);
  }, []);

  const rememberRun = useCallback((taskId: string, runId: string) => {
    if (deletedTaskIdsRef.current.has(taskId)) return;
    setObservedRunsByTask((prev) => {
      const ids = prev[taskId] ?? [];
      return ids.includes(runId) ? prev : { ...prev, [taskId]: [...ids, runId] };
    });
  }, []);

  const hydrateRun = useCallback(async (c: DaemonConnection, runId: string, isCancelled: () => boolean) => {
    while (!isCancelled()) {
      const offset = nextOffsetByRunRef.current[runId] ?? 0;
      const { entries, nextOffset } = await daemonApi.getRunLogs(c, runId, offset);
      if (isCancelled()) return;
      // Only a contiguous HTTP log response can advance the hydration watermark.
      nextOffsetByRunRef.current[runId] = Math.max(nextOffsetByRunRef.current[runId] ?? 0, nextOffset);
      if (entries.length > 0) setLogsByRun((prev) => mergeRunLogs(prev, runId, entries));
      if (nextOffset <= offset) return;
    }
  }, []);

  const seedWorkspaceStatuses = useCallback((c: DaemonConnection, projects: Workspace[], isCancelled: () => boolean) => {
    const chatsBefore = { ...chatUpdatesRef.current };
    const specsBefore = { ...specUpdatesRef.current };
    for (const ws of projects) {
      // Older daemons may not support both endpoints. Each baseline is independent.
      void daemonApi.listChats(c, ws.id)
        .then(({ sessions }) => {
          if (isCancelled()) return;
          const chats = sessions.filter((chat) =>
            chatsBefore[chat.id] === chatUpdatesRef.current[chat.id] && !deletedChatIdsRef.current.has(chat.id));
          remember(seenStatusesRef.current, { chats });
          // The palette searches the chats of every project, opened or not.
          setChats((prev) => chats.reduce(upsertChatSession, prev));
        })
        .catch(() => {});
      void daemonApi.listSpecs(c, ws.id)
        .then(({ specs }) => {
          if (isCancelled()) return;
          const current = specs.filter((spec) => specsBefore[spec.id] === specUpdatesRef.current[spec.id]);
          remember(seenStatusesRef.current, { specs: current });
        })
        .catch(() => {});
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    let opened = false;
    function refreshVaultConfig(c: DaemonConnection) {
      const revision = ++vaultConfigRevisionRef.current;
      daemonApi.getVaultConfig(c)
        .then(({ config }) => {
          if (!cancelled && revision === vaultConfigRevisionRef.current) setVaultConfig(config);
        })
        .catch((e: unknown) => {
          if (!cancelled && revision === vaultConfigRevisionRef.current && !c.outdated && !vaultUnavailable(e)) {
            setVaultConfigError(errorMessage(e));
          }
        });
    }
    window.acpBridge
      .getDaemonConnection()
      .then(async (c) => {
        if (cancelled) return;
        setConn(c);
        refreshVaultConfig(c);
        const [{ workspaces: wsList }, { tasks: taskList }, { providers: providerList }, { items: pendingInbox }] = await Promise.all([
          daemonApi.listWorkspaces(c),
          daemonApi.listTasks(c),
          daemonApi.listProviders(c),
          daemonApi.listInbox(c, "pending")
        ]);
        if (cancelled) return;
        workspacesRef.current = wsList;
        remember(seenStatusesRef.current, { tasks: taskList });
        hydratedRef.current = true;
        seedWorkspaceStatuses(c, wsList, () => cancelled);
        setWorkspaces(wsList);
        setTasks(taskList);
        setProviders(providerList);
        setInboxItems(pendingInbox);
        if (wsList[0]) setSelectedWs(wsList[0].id);
        else onNoWorkspaceRef.current();
        const first = taskList.find((task) => task.workspaceId === wsList[0]?.id);
        if (first) selectTask(first.id);

        // A health check that finished before the socket opened was not broadcast to it.
        const onOpen = () => {
          if (cancelled) return;
          if (opened) {
            hydratedRef.current = false;
            seedWorkspaceStatuses(c, workspacesRef.current.filter((ws) => ws.id !== selectedWsRef.current), () => cancelled);
            setStreamingByChat({});
          }
          opened = true;
          setLiveRevision((revision) => revision + 1);
          setSkillsRevision((revision) => revision + 1);
          setProblemsRevision((revision) => revision + 1);
          setCatalogRevision((revision) => revision + 1);
          refreshVaultConfig(c);
          daemonApi.getRebaseStatus(c)
            .then(({ items }) => { if (!cancelled) setRebaseStatus(items); })
            // A daemon from an older app version may not know this route yet.
            .catch((e: unknown) => { if (!cancelled && !c.outdated) setError(errorMessage(e)); });
          daemonApi.listProviders(c)
            .then(({ providers: list }) => { if (!cancelled) setProviders(list); })
            .catch((e: unknown) => { if (!cancelled) setError(errorMessage(e)); });
        };
        function maybeNotify(msg: WsServerMessage) {
          const draft = notificationFor(seenStatusesRef.current, msg, hydratedRef.current);
          if (!draft) return;
          const project = workspacesRef.current.find((w) => w.id === draft.workspaceId)?.name ?? "";
          void window.acpBridge.notifications.notify({ ...draft, project }).catch(() => {});
        }
        const onMessage = (evt: MessageEvent) => {
          if (cancelled) return;
          try {
            const msg = WsServerMessageSchema.parse(JSON.parse(String(evt.data)));
            if (msg.kind === "workspace.updated") {
              setWorkspaces((prev) => prev.map((w) => (w.id === msg.workspace.id ? msg.workspace : w)));
            } else if (msg.kind === "vault.config.updated") {
              vaultConfigRevisionRef.current += 1;
              setVaultConfig(msg.config);
            } else if (msg.kind === "vault.sync.updated") {
              upsertSync(msg.sync);
            } else if (msg.kind === "task.updated") {
              if (deletedTaskIdsRef.current.has(msg.task.id)) return;
              taskUpdatesRef.current[msg.task.id] = (taskUpdatesRef.current[msg.task.id] ?? 0) + 1;
              maybeNotify(msg);
              setTasks((prev) => [msg.task, ...prev.filter((task) => task.id !== msg.task.id)]);
            } else if (msg.kind === "task.deleted") {
              removal.current.removeTask(msg.taskId);
            } else if (msg.kind === "chat.session.updated") {
              if (deletedChatIdsRef.current.has(msg.session.id)) return;
              chatUpdatesRef.current[msg.session.id] = (chatUpdatesRef.current[msg.session.id] ?? 0) + 1;
              maybeNotify(msg);
              updateChatSession(msg.session);
            } else if (msg.kind === "chat.session.deleted") {
              removal.current.removeChat(msg.chatSessionId);
            } else if (msg.kind === "chat.check.updated") {
              updateCheck(msg.check);
            } else if (msg.kind === "chat.message.created") {
              if (!deletedChatIdsRef.current.has(msg.message.chatSessionId)) addChatMessage(msg.message);
            } else if (msg.kind === "chat.chunk") {
              if (deletedChatIdsRef.current.has(msg.chatSessionId)) return;
              setStreamingByChat((prev) => ({
                ...prev,
                [msg.chatSessionId]: prev[msg.chatSessionId] ? `${prev[msg.chatSessionId]}\n${msg.text}` : msg.text
              }));
            } else if (msg.kind === "memory.updated") {
              // Refetch so the active search and superseded filter stay server-accurate.
              setMemoryRevision((revision) => revision + 1);
            } else if (msg.kind === "playbooks.updated") {
              setProblemsRevision((revision) => revision + 1);
            } else if (msg.kind === "skills.changed") {
              setSkillsRevision((revision) => revision + 1);
            } else if (msg.kind === "skill.install") {
              updateInstall(msg.request);
            } else if (msg.kind === "provider.updated") {
              setProviders((prev) => upsertProvider(prev, msg.provider));
            } else if (msg.kind === "providers.synced") {
              setProviders(msg.providers);
              setCatalogRevision((revision) => revision + 1);
            } else if (msg.kind === "quota.notice.updated") {
              const { kind: _kind, ...notice } = msg;
              updateQuotaNotice(notice);
            } else if (msg.kind === "diff.comment.updated" && msg.comment.taskId === selectedTaskIdRef.current) {
              setDetail((prev) => upsertComment(prev, msg.comment));
            } else if (msg.kind === "rebase.status") {
              setRebaseStatus(({ [msg.taskId]: _old, ...rest }) => msg.status ? { ...rest, [msg.taskId]: msg.status } : rest);
            } else if (msg.kind === "inbox.updated") {
              updateInbox(msg.item);
            } else if (msg.kind === "artifact.created" || msg.kind === "artifact.updated") {
              if (msg.artifact.kind === "spec") {
                maybeNotify(msg);
                updateSpec(msg.artifact);
              } else updateArtifact(msg.artifact);
            } else if (msg.kind === "run.chunk" && msg.taskId === selectedTaskIdRef.current) {
              rememberRun(msg.taskId, msg.runId);
              setLogsByRun((prev) => mergeRunLogs(prev, msg.runId, [
                { offset: msg.offset, stream: msg.stream, line: msg.line }
              ]));
            } else if (msg.kind === "resync.required") {
              // Only log chunks need recovery. Status events still arrive on this socket.
              setLiveRevision((revision) => revision + 1);
              rememberRun(msg.taskId, msg.runId);
              void hydrateRun(c, msg.runId, () => cancelled).catch((e: unknown) => {
                if (!cancelled) setError(errorMessage(e));
              });
            } else if (msg.kind === "event" && msg.event.type === "run.started" && msg.event.runId &&
                       msg.event.taskId === selectedTaskIdRef.current) {
              rememberRun(msg.event.taskId, msg.event.runId);
            } else if (msg.kind === "event") {
              addNotice(msg.event);
            }
          } catch (e: unknown) {
            setError(errorMessage(e));
          }
        };
        function connect() {
          const socket = new WebSocket(c.wsUrl);
          ws = socket;
          socket.onopen = onOpen;
          socket.onerror = () => {
            if (!cancelled && !opened) setError("WebSocket connection to daemon failed");
          };
          socket.onclose = () => {
            if (!cancelled) reconnect = setTimeout(connect, 1000);
          };
          socket.onmessage = (evt) => { if (ws === socket) onMessage(evt); };
        }
        connect();
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
      clearTimeout(reconnect);
      ws?.close();
    };
  }, [hydrateRun, rememberRun, selectTask, updateInbox, updateArtifact, addNotice, updateChatSession, addChatMessage, setStreamingByChat, updateInstall, updateQuotaNotice, updateSpec, seedWorkspaceStatuses, upsertSync]);

  useEffect(() => {
    if (!conn) return;
    let cancelled = false;
    daemonApi.getModelCatalog(conn)
      .then((catalog) => { if (!cancelled) setModelCatalog(catalog); })
      .catch((e: unknown) => { if (!cancelled && !conn.outdated) setError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [conn, catalogRevision]);

  useEffect(() => {
    if (!conn) return;
    let cancelled = false;
    const live: QuotaNoticeView[] = [];
    quotaLiveUpdatesRef.current = live;
    daemonApi.listQuotaNotices(conn)
      .then(({ notices: snapshot }) => {
        if (!cancelled) setQuotaNotices((prev) => mergeQuotaNotices(prev, snapshot, live));
      })
      .catch((e: unknown) => { if (!cancelled && !conn.outdated) setError(errorMessage(e)); })
      .finally(() => { if (quotaLiveUpdatesRef.current === live) quotaLiveUpdatesRef.current = null; });
    return () => { cancelled = true; };
  }, [conn, liveRevision]);

  useEffect(() => {
    if (!conn || liveRevision === 0) return;
    let cancelled = false;
    const known = tasks.map((task) => task.id);
    const before = { ...taskUpdatesRef.current };
    daemonApi.listTasks(conn)
      .then(({ tasks: snapshot }) => {
        if (cancelled) return;
        const live = new Set(snapshot.map((task) => task.id));
        for (const id of known) {
          if (!live.has(id) && before[id] === taskUpdatesRef.current[id]) removal.current.removeTask(id);
        }
        const current = snapshot.filter((t) => before[t.id] === taskUpdatesRef.current[t.id] && !deletedTaskIdsRef.current.has(t.id));
        remember(seenStatusesRef.current, { tasks: current });
        setTasks((prev) => current.reduce(upsertTask, prev));
      })
      .catch((e: unknown) => { if (!cancelled) setError(errorMessage(e)); })
      .finally(() => { if (!cancelled) hydratedRef.current = true; });
    daemonApi.listInbox(conn)
      .then(({ items }) => { if (!cancelled) items.forEach(updateInbox); })
      .catch((e: unknown) => { if (!cancelled) setError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [conn, liveRevision, updateInbox]);

  useEffect(() => {
    if (!conn || !selectedTaskId) return;
    let cancelled = false;
    daemonApi.getTaskDetail(conn, selectedTaskId)
      .then((taskDetail) => {
        if (cancelled || selectedTaskIdRef.current !== selectedTaskId) return;
        setDetailFailed(null);
        const updates = detailUpdatesRef.current;
        const taskInbox = updates.inboxItems.reduce(upsertInboxItem, taskDetail.inboxItems);
        setInboxItems((prev) => taskInbox.reduce(upsertInboxItem, prev));
        setDetail({
          ...taskDetail,
          inboxItems: taskInbox,
          artifacts: updates.artifacts.reduce(upsertById, taskDetail.artifacts),
          events: updates.events.reduce(upsertEvent, taskDetail.events)
        });
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setDetailFailed(selectedTaskId);
        setError(errorMessage(e));
      });
    return () => { cancelled = true; };
  }, [conn, selectedTaskId, activeTask?.status, activeTask?.worktreePath, activeTask?.runCount, activeTask?.handoffCount, observedRunIds, activeTaskWorkspace, liveRevision, detailRevision]);

  useEffect(() => {
    if (!conn || !selectedTaskId) return;
    let cancelled = false;
    const ids = new Set([...(detailRuns?.map((run) => run.id) ?? []), ...(observedRunIds ?? [])]);
    for (const runId of ids) {
      void hydrateRun(conn, runId, () => cancelled).catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      });
    }
    return () => { cancelled = true; };
  }, [conn, selectedTaskId, detailRuns, observedRunIds, hydrateRun]);

  useEffect(() => {
    if (!conn || !selectedWs) return;
    let cancelled = false;
    const known = chats.filter((chat) => chat.workspaceId === selectedWs).map((chat) => chat.id);
    const before = { ...chatUpdatesRef.current };
    daemonApi.listChats(conn, selectedWs)
      .then(({ sessions }) => {
        if (cancelled) return;
        const live = new Set(sessions.map((chat) => chat.id));
        for (const id of known) {
          if (!live.has(id) && before[id] === chatUpdatesRef.current[id]) removal.current.removeChat(id);
        }
        const current = sessions.filter((c) => before[c.id] === chatUpdatesRef.current[c.id] && !deletedChatIdsRef.current.has(c.id));
        remember(seenStatusesRef.current, { chats: current });
        setChats((prev) => current.reduce(upsertChatSession, prev));
      })
      .catch((e: unknown) => { if (!cancelled) setError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [conn, selectedWs, liveRevision, setChats]);

  useEffect(() => {
    if (!conn || !activeChat) return;
    const id = activeChat.id;
    let cancelled = false;
    const before = { ...(checkUpdatesRef.current[id] ?? {}) };
    daemonApi.listChatChecks(conn, id)
      .then(({ checks }) => {
        if (cancelled || deletedChatIdsRef.current.has(id)) return;
        const after = checkUpdatesRef.current[id] ?? {};
        const snapshotIds = new Set(checks.map((item) => item.id));
        setChecksByChat((prev) => {
          const current = prev[id] ?? [];
          // Keep checks that arrived or changed while the fetch was in flight; drop evicted ones.
          const liveDuringFetch = current.filter((item) =>
            !snapshotIds.has(item.id) && (after[item.id] ?? 0) > (before[item.id] ?? 0));
          const merged = checks.reduce((acc, item) => {
            if ((after[item.id] ?? 0) > (before[item.id] ?? 0)) {
              const existing = current.find((entry) => entry.id === item.id);
              if (existing) return upsertCheck(acc, existing);
            }
            return upsertCheck(acc, item);
          }, liveDuringFetch);
          return { ...prev, [id]: merged };
        });
      })
      .catch(() => { /* Older versions may lack this route. */ });
    return () => { cancelled = true; };
  }, [conn, activeChat?.id, liveRevision]);

  useEffect(() => {
    if (!conn || !selectedWs) return;
    let cancelled = false;
    const before = { ...specUpdatesRef.current };
    daemonApi.listSpecs(conn, selectedWs)
      .then((result) => {
        if (cancelled) return;
        const current = result.specs.filter((spec) => before[spec.id] === specUpdatesRef.current[spec.id]);
        remember(seenStatusesRef.current, { specs: current });
        setSpecs((prev) => current.reduce(upsertSpec, prev));
      })
      .catch((e: unknown) => { if (!cancelled) setError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [conn, selectedWs, liveRevision]);

  useEffect(() => {
    if (!conn || !selectedWs || conn.outdated) return;
    let cancelled = false;
    const before = vaultSyncsRef.current[selectedWs] ?? [];
    daemonApi.listVaultSyncs(conn, selectedWs)
      .then(({ syncs }) => {
        if (cancelled) return;
        setVaultSyncsByWs((prev) => ({
          ...prev,
          // The upsert keeps newer records. Prefer live updates during this fetch on timestamp ties.
          [selectedWs]: syncs.reduce((items, sync) => {
            const existing = items.find((item) => item.id === sync.id);
            if (existing && existing.updatedAt === sync.updatedAt && !before.includes(existing)) return items;
            return upsertVaultSync(items, sync);
          }, prev[selectedWs] ?? [])
        }));
      })
      .catch((e: unknown) => { if (!cancelled && !vaultUnavailable(e)) setVaultSyncError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [conn, selectedWs, liveRevision]);

  useEffect(() => {
    if (!conn || !selectedWs) return;
    let cancelled = false;
    daemonApi.listMemory(conn, selectedWs, { q: memoryFilter.q.trim(), includeSuperseded: memoryFilter.includeSuperseded })
      .then(({ items }) => { if (!cancelled) setMemory({ workspaceId: selectedWs, items }); })
      .catch((e: unknown) => { if (!cancelled) setError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [conn, selectedWs, memoryFilter, memoryRevision]);

  useEffect(() => {
    if (!conn || !selectedWs) return;
    let cancelled = false;
    daemonApi.listPlaybooks(conn, selectedWs)
      .then(({ playbooks }) => { if (!cancelled) setProblems({ workspaceId: selectedWs, items: playbooks }); })
      // A daemon from an older app version may not know this route yet.
      .catch((e: unknown) => { if (!cancelled && !conn.outdated) setError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [conn, selectedWs, problemsRevision]);

  useEffect(() => {
    if (!conn || !selectedWs) return;
    let cancelled = false;
    daemonApi.listSkills(conn, selectedWs)
      .then(({ skills }) => { if (!cancelled) setSkillList({ workspaceId: selectedWs, items: skills }); })
      // A daemon from an older app version may not know this route yet.
      .catch((e: unknown) => { if (!cancelled && !conn.outdated) setError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [conn, selectedWs, skillsRevision]);

  useEffect(() => {
    if (!conn || !selectedChatId) return;
    let cancelled = false;
    daemonApi.getChatDetail(conn, selectedChatId)
      .then(({ session, messages, tasks: linked }) => {
        if (cancelled) return;
        if (deletedChatIdsRef.current.has(session.id)) return;
        setChats((prev) => upsertChatSession(prev, session));
        // An entry, even an empty one, means the conversation has been read.
        setMessagesByChat((prev) => {
          const next = mergeMessages(prev, session.id, messages);
          return next[session.id] ? next : { ...next, [session.id]: [] };
        });
        setTasks((prev) => linked.reduce(upsertTask, prev));
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setMessagesByChat((prev) => prev[selectedChatId] ? prev : { ...prev, [selectedChatId]: [] });
        setError(errorMessage(e));
      });
    return () => { cancelled = true; };
  }, [conn, selectedChatId, setChats, setMessagesByChat, liveRevision]);

  function invalidatePreview() {
    previewRevisionRef.current += 1;
    setPreview(null);
  }

  function selectWorkspace(id: string) {
    setSelectedWs(id);
    setAttachedFoldersError(null);
    if (selectedTaskIdRef.current && !taskInWorkspace(tasks, selectedTaskIdRef.current, id)) selectTask(null);
    setMemoryFilter(emptyMemoryFilter);
    invalidatePreview();
  }

  function selectProfile(id: TaskProfileId) {
    setProfile(id);
    invalidatePreview();
  }

  function updateCheck(check: CheckProposal) {
    const id = check.chatSessionId;
    if (deletedChatIdsRef.current.has(id)) return;
    const perChat = checkUpdatesRef.current[id] ?? (checkUpdatesRef.current[id] = {});
    perChat[check.id] = (perChat[check.id] ?? 0) + 1;
    setChecksByChat((prev) => ({ ...prev, [id]: upsertCheck(prev[id] ?? [], check) }));
  }

  async function handleCheck(checkId: string, action: typeof daemonApi.runChatCheck) {
    if (!conn || !activeChat || activeChat.status === "running" || runningCheckId !== null) return;
    setRunningCheckId(checkId);
    try {
      await runAction(async () => {
        const { check } = await action(conn, activeChat.id, checkId);
        updateCheck(check);
      });
    } finally {
      setRunningCheckId(null);
    }
  }

  async function runAction(action: () => Promise<void>): Promise<boolean> {
    setError(null);
    try {
      await action();
      return true;
    } catch (e: unknown) {
      setError(errorMessage(e));
      return false;
    }
  }

  async function runQuotaAction(key: string, action: () => Promise<void>): Promise<boolean> {
    const pending = quotaRequestsRef.current;
    if (pending.has(key)) return false;
    pending.add(key);
    try {
      return await runAction(async () => {
        try {
          await action();
        } catch (error) {
          if (error instanceof RequestError && [400, 409].includes(error.status)) {
            setLiveRevision((revision) => revision + 1);
            setCatalogRevision((revision) => revision + 1);
          }
          throw error;
        }
      });
    } finally {
      pending.delete(key);
    }
  }

  function handleDismissQuotaNotice(id: string) {
    if (!conn) return Promise.resolve(false);
    return runQuotaAction(`notice:${id}`, async () => {
      const { notice } = await daemonApi.dismissQuotaNotice(conn, id);
      updateQuotaNotice(notice);
    });
  }

  function getSpecPayload(id: string): SpecPayload | undefined {
    return specs.find((spec) => spec.id === id)?.payload as SpecPayload | undefined;
  }

  function handleQuotaSwitch({ kind, id }: QuotaTarget, selection: ModelSelection) {
    if (!conn) return Promise.resolve(false);
    return runQuotaAction(`${kind}:${id}`, async () => {
      if (kind === "chat") {
        const revision = chats.find((chat) => chat.id === id)?.leadState?.revision ?? 0;
        const { session } = await daemonApi.updateChat(conn, id, { leadSelection: selection, revision });
        updateChatSession(session);
      } else if (kind === "task") {
        const revision = tasks.find((task) => task.id === id)?.selectionState?.revision ?? 0;
        const { task } = await daemonApi.updateTaskSelection(conn, id, { selection, revision });
        setTasks((prev) => upsertTask(prev, task));
      } else {
        const revision = getSpecPayload(id)?.selectionState?.revision ?? 0;
        const { spec } = await daemonApi.updateSpecSelection(conn, id, { selection, revision });
        updateSpec(spec);
      }
      saved("Model choice saved");
    });
  }

  function handleQuotaContinue({ kind, id }: QuotaTarget, selection: ModelSelection) {
    if (!conn) return Promise.resolve(false);
    return runQuotaAction(`${kind}:${id}`, async () => {
      if (kind === "chat") {
        const chat = chats.find((entry) => entry.id === id);
        if (chat?.status !== "awaiting_model" || !chat.pauseId) return;
        setStreamingByChat((prev) => withoutKey(prev, id));
        const { session } = await daemonApi.continueChat(conn, id, {
          selection, pauseId: chat.pauseId, revision: chat.leadState?.revision ?? 0
        });
        updateChatSession(session);
        setLiveRevision((revision) => revision + 1);
      } else if (kind === "task") {
        const pause = pendingQuota(inboxItems, id);
        if (!pause) return;
        const { item, task } = await daemonApi.resolveInboxItem(conn, pause.id, "approved", undefined, selection);
        updateInbox(item);
        setTasks((prev) => upsertTask(prev, task));
      } else {
        const payload = getSpecPayload(id);
        if (payload?.status !== "awaiting_model" || !payload.pauseId) return;
        const { spec } = await daemonApi.continueSpec(conn, id, {
          selection, pauseId: payload.pauseId, revision: payload.selectionState?.revision ?? 0
        });
        updateSpec(spec);
      }
    });
  }

  function handleNewChat(choices: ChatChoices = {}, onCreated?: (chatId: string) => void) {
    if (!conn || !selectedWs) return;
    void runAction(async () => {
      const { session } = await daemonApi.createChat(conn, selectedWs, { title: "New Chat", autoWake: false, ...choices });
      updateChatSession(session);
      onCreated?.(session.id);
      if (selectedWsRef.current === selectedWs) setSelectedChatId(session.id);
      setDrafts((prev) => moveDraft(prev, draftKey({ mode: "chat", workspaceId: selectedWs }), draftKey({ mode: "chat", chatId: session.id, workspaceId: selectedWs })));
      setSkillChips((prev) => moveSkills(prev, draftKey({ mode: "chat", workspaceId: selectedWs }), draftKey({ mode: "chat", chatId: session.id, workspaceId: selectedWs })));
    });
  }

  /** The first message of a new chat. */
  async function handleStartChat(content: string, skills: SkillRef[] | undefined, onCreated: (chatId: string) => void, choices: ChatChoices = {}): Promise<boolean> {
    if (!conn || !selectedWs) return false;
    return runAction(async () => {
      const { session } = await daemonApi.createChat(conn, selectedWs, { title: content.slice(0, 60), autoWake: false, ...choices });
      updateChatSession(session);
      if (selectedWsRef.current === selectedWs) setSelectedChatId(session.id);
      onCreated(session.id);
      const sent = await daemonApi.sendChatMessage(conn, session.id, content, skills);
      addChatMessage(sent.message);
      updateChatSession(sent.session);
    });
  }

  async function handleBranchChat(chatId: string, messageId: string): Promise<boolean> {
    if (!conn || !selectedWs) return false;
    const branched = await runAction(async () => {
      const { session } = await daemonApi.branchChat(conn, chatId, messageId);
      updateChatSession(session);
      if (selectedWsRef.current === selectedWs) setSelectedChatId(session.id);
    });
    return branched && selectedWsRef.current === selectedWs;
  }

  function handleChatTurn(turn: () => ReturnType<typeof daemonApi.sendChatMessage>): Promise<boolean> {
    return runAction(async () => {
      // A model chosen just before Send must be saved first.
      await chatSaves.current.idle();
      const { session, message } = await turn();
      addChatMessage(message);
      updateChatSession(session);
    });
  }

  function handleUpdateChat(chatId: string, patch: UpdateChatSessionInput): Promise<boolean> {
    if (!conn) return Promise.resolve(false);
    return runAction(() => chatSaves.current.run(chatId, async (saved) => {
      const body = "revision" in patch && saved !== undefined ? { ...patch, revision: Math.max(saved, patch.revision ?? 0) } : patch;
      try {
        const { session } = await daemonApi.updateChat(conn, chatId, body);
        updateChatSession(session);
        return session.leadState?.revision;
      } catch (e: unknown) {
        if (e instanceof RequestError && e.status === 409) {
          const { session } = await daemonApi.getChatDetail(conn, chatId);
          updateChatSession(session);
        }
        throw e;
      }
    }));
  }

  function handleQueuedChat(call: () => Promise<{ session: ChatSession }>): Promise<boolean> {
    return runAction(async () => {
      // A model chosen just before must be saved first.
      await chatSaves.current.idle();
      updateChatSession((await call()).session);
    });
  }

  function handleStopChat(chatId: string) {
    if (!conn) return;
    void runAction(async () => { await daemonApi.stopChat(conn, chatId); });
  }

  async function handleMemoryWrite(write: (c: DaemonConnection) => Promise<unknown>): Promise<boolean> {
    if (!conn) return false;
    return runAction(async () => {
      await write(conn);
      saved("Note saved");
      setMemoryRevision((revision) => revision + 1);
    });
  }

  /** Read again even when it failed: the card may have been handled elsewhere. */
  async function handleProblem(action: (c: DaemonConnection) => Promise<unknown>): Promise<boolean> {
    if (!conn) return false;
    const done = await runAction(async () => { await action(conn); });
    setProblemsRevision((revision) => revision + 1);
    return done;
  }

  async function handleSaveProblem(signature: string, input: SavePlaybookInput): Promise<boolean> {
    const done = await handleProblem((c) => daemonApi.savePlaybook(c, selectedWs, signature, input));
    if (done && input.target === "agents") toast.warning("AGENTS.md changed. Commit it before starting new tasks.", { duration: 10_000 });
    else if (done) saved("Note saved");
    return done;
  }

  function handleIgnoreProblem(signature: string) {
    return handleProblem((c) => daemonApi.dismissPlaybook(c, selectedWs, signature));
  }

  async function handleAddWorkspace() {
    if (!conn) return;
    setError(null);
    try {
      const activeWs = workspaces.find((ws) => ws.id === selectedWs);
      const startPath = activeWs ? parentDir(activeWs.rootPath) : undefined;
      const folder = await pickFolder(startPath);
      if (!folder) return;
      const name = folder.split(/[\\/]/).filter(Boolean).at(-1) ?? "workspace";
      const samePath = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/, "");
      const known = workspaces.find((workspace) => samePath(workspace.rootPath) === samePath(folder));
      const created = known ?? await daemonApi.createWorkspace(conn, { name, rootPath: folder });
      if (!known) setWorkspaces((prev) => [created, ...prev]);
      selectWorkspace(created.id);
    } catch (e: unknown) {
      setError(errorMessage(e));
    }
  }

  async function handleUpdateMainBranch(workspaceId: string, mainBranch: string) {
    if (!conn || savingMainBranch) return;
    setError(null);
    setSavingMainBranch(true);
    try {
      const workspace = await daemonApi.updateMainBranch(conn, workspaceId, mainBranch);
      setWorkspaces((prev) => prev.map((w) => (w.id === workspace.id ? workspace : w)));
      if (selectedWsRef.current === workspace.id) invalidatePreview();
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setSavingMainBranch(false);
    }
  }

  async function handleUpdateAttachedFolders(workspaceId: string, folders: AttachedFolderInput[]): Promise<boolean> {
    if (!conn || savingAttachedFolders) return false;
    setAttachedFoldersError(null);
    setSavingAttachedFolders(true);
    try {
      const { workspace } = await daemonApi.updateAttachedFolders(conn, workspaceId, folders);
      setWorkspaces((prev) => prev.map((w) => (w.id === workspace.id ? workspace : w)));
      invalidatePreview();
      saved("Attached folders updated");
      return true;
    } catch (e: unknown) {
      setAttachedFoldersError(errorMessage(e));
      return false;
    } finally {
      setSavingAttachedFolders(false);
    }
  }

  async function handleUpdateVaultConfig(input: UpdateVaultConfigInput): Promise<boolean> {
    if (!conn || savingVaultConfig) return false;
    setVaultConfigError(null);
    setSavingVaultConfig(true);
    try {
      const { config } = await daemonApi.updateVaultConfig(conn, input);
      vaultConfigRevisionRef.current += 1;
      setVaultConfig(config);
      setVaultConfigError(null);
      return true;
    } catch (e: unknown) {
      setVaultConfigError(errorMessage(e));
      return false;
    } finally {
      setSavingVaultConfig(false);
    }
  }

  async function handleUpdateWorkspaceVault(workspaceId: string, vaultSubpath: string | null): Promise<boolean> {
    if (!conn || savingWorkspaceVault) return false;
    setWorkspaceVaultError(null);
    setSavingWorkspaceVault(true);
    try {
      const { workspace } = await daemonApi.updateWorkspaceVault(conn, workspaceId, vaultSubpath);
      setWorkspaces((prev) => prev.map((w) => (w.id === workspace.id ? workspace : w)));
      return true;
    } catch (e: unknown) {
      setWorkspaceVaultError(errorMessage(e));
      return false;
    } finally {
      setSavingWorkspaceVault(false);
    }
  }

  async function runVaultSyncAction(
    action: (c: DaemonConnection) => Promise<{ sync: VaultSyncRecord }>,
    message?: string,
    workspaceId?: string
  ): Promise<boolean> {
    if (!conn || vaultSyncBusy || vaultSyncPendingRef.current) return false;
    vaultSyncPendingRef.current = true;
    setVaultSyncError(null);
    setVaultSyncBusy(true);
    try {
      const { sync } = await action(conn);
      upsertSync(sync);
      setVaultSyncError(null);
      if (message) saved(message);
      return true;
    } catch (e: unknown) {
      setVaultSyncError(errorMessage(e));
      const refreshWsId = workspaceId ?? selectedWsRef.current;
      if (refreshWsId && !conn.outdated) {
        void daemonApi.listVaultSyncs(conn, refreshWsId)
          .then(({ syncs }) => {
            setVaultSyncsByWs((prev) => ({
              ...prev,
              [refreshWsId]: syncs.reduce((list, item) => upsertVaultSync(list, item), prev[refreshWsId] ?? [])
            }));
          })
          .catch(() => {});
      }
      return false;
    } finally {
      vaultSyncPendingRef.current = false;
      setVaultSyncBusy(false);
    }
  }

  function handleStartVaultSync(workspaceId: string, taskId?: string): Promise<boolean> {
    return runVaultSyncAction((c) => daemonApi.startVaultSync(c, workspaceId, { taskId }), undefined, workspaceId);
  }

  function handleApplyVaultSync(syncId: string): Promise<boolean> {
    return runVaultSyncAction((c) => daemonApi.applyVaultSync(c, syncId), "Vault notes updated");
  }

  function handleDiscardVaultSync(syncId: string): Promise<boolean> {
    return runVaultSyncAction((c) => daemonApi.discardVaultSync(c, syncId));
  }

  function handleUndoVaultSync(syncId: string): Promise<boolean> {
    return runVaultSyncAction((c) => daemonApi.undoVaultSync(c, syncId), "Vault notes restored");
  }

  async function handleSyncConfig(allowBootstrapCommands?: boolean) {
    if (!conn || !selectedWs || syncingConfig) return;
    setError(null);
    setSyncingConfig(true);
    try {
      const { workspace } = await daemonApi.syncWorkspaceConfig(conn, selectedWs, allowBootstrapCommands);
      setWorkspaces((prev) => prev.map((w) => (w.id === workspace.id ? workspace : w)));
      setCatalogRevision((revision) => revision + 1);
      invalidatePreview();
      saved(allowBootstrapCommands === undefined ? "Project settings reloaded" : "Setting saved");
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setSyncingConfig(false);
    }
  }

  async function handleSaveProjectSetup(workspaceId: string, input: SetupInput): Promise<boolean> {
    if (!conn || savingSetup) return false;
    setError(null);
    setSavingSetup(true);
    try {
      const { workspace } = await daemonApi.saveWorkspaceSetup(conn, workspaceId, input);
      setWorkspaces((prev) => prev.map((w) => (w.id === workspace.id ? workspace : w)));
      setCatalogRevision((revision) => revision + 1);
      invalidatePreview();
      toast.warning("Saved .acp.yaml. Commit it before starting a new task.", { duration: 10_000 });
      return true;
    } catch (e: unknown) {
      setError(errorMessage(e), workspaceId);
      return false;
    } finally {
      setSavingSetup(false);
    }
  }

  async function handleCheckHealth() {
    if (!conn) return;
    setError(null);
    setCheckingHealth(true);
    try {
      const { providers: updated } = await daemonApi.runHealthCheck(conn);
      setProviders(updated);
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setCheckingHealth(false);
    }
  }

  async function handleResetCooldown(id: string) {
    if (!conn) return;
    try {
      const { provider } = await daemonApi.resetCooldown(conn, id);
      setProviders((prev) => upsertProvider(prev, provider));
    } catch (e: unknown) {
      setError(errorMessage(e));
    }
  }

  const taskSelection = taskSelectionsByWorkspace[selectedWs] ?? autoSelection;
  function setTaskSelection(selection: ModelSelection) {
    setTaskSelectionsByWorkspace((prev) => ({ ...prev, [selectedWs]: selection }));
    invalidatePreview();
  }
  const input: CreateTaskInput = { workspaceId: selectedWs, ...taskInput(prompt, profile, taskSelection), ...(skillChips[promptKey]?.length && { skills: skillChips[promptKey] }) };
  // A preview describes one request: it closes when the request changes, however that happens.
  const inputKey = JSON.stringify(input);
  useEffect(() => invalidatePreview(), [inputKey, catalogRevision]);
  const canStart = Boolean(conn && selectedWs && input.prompt && !starting && !previewing &&
    selectionSchema(modelCatalog).safeParse(taskSelection).success);

  async function handlePreview(previewInput: CreateTaskInput) {
    if (!conn || !canStart) return;
    setError(null);
    setPreviewing(true);
    const revision = ++previewRevisionRef.current;
    try {
      const result = await daemonApi.previewDryRun(conn, previewInput);
      if (revision === previewRevisionRef.current) setPreview({ input: previewInput, result, revision });
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setPreviewing(false);
    }
  }

  function adoptTaskStart({ task, run }: Awaited<ReturnType<typeof daemonApi.createTask>>, startedIn: string) {
    if (!seenStatusesRef.current.has(`task:${task.id}`) &&
        task.status !== "needs_approval" && task.status !== "failed" && task.status !== "ready_to_merge") {
      remember(seenStatusesRef.current, { tasks: [task] });
    }
    // The WebSocket may have already delivered a newer task update.
    setTasks((prev) => prev.some((t) => t.id === task.id) ? prev : [task, ...prev]);
    if (selectedWsRef.current === startedIn) selectTask(task.id);
    if (run) rememberRun(task.id, run.id);
  }

  async function handleStartTask(taskInput: CreateTaskInput = input): Promise<string | null> {
    if (!conn || !taskInput.workspaceId || !taskInput.prompt.trim() || starting) return null;
    setError(null);
    setStarting(true);
    const startedIn = selectedWsRef.current;
    try {
      // A task started from a chat uses the chat's saved worker.
      if (taskInput.chatSessionId) await chatSaves.current.idle();
      const result = await daemonApi.createTask(conn, taskInput);
      adoptTaskStart(result, startedIn);
      if (!taskInput.chatSessionId) {
        const key = draftKey({ mode: "newTask", workspaceId: taskInput.workspaceId });
        if (!taskInput.pullRequest) setDrafts((prev) => clearSent(prev, key, taskInput.prompt));
        setSkillChips((prev) => removeSkills(prev, key, taskInput.skills));
      }
      invalidatePreview();
      return result.task.id;
    } catch (e: unknown) {
      setError(errorMessage(e));
      return null;
    } finally {
      setStarting(false);
    }
  }

  async function handleRewind(checkpointId: string, instructions: string, selection?: ModelSelection): Promise<boolean> {
    if (!conn) return false;
    const startedIn = selectedWsRef.current;
    return runAction(async () => {
      const result = await daemonApi.rewind(conn, checkpointId, { prompt: instructions, selection });
      adoptTaskStart(result, startedIn);
    });
  }

  async function handleUpdateFromMain() {
    if (!conn || !selectedTaskId || updatingTaskId) return;
    setUpdatingTaskId(selectedTaskId);
    await runAction(async () => {
      const { task, result } = await daemonApi.updateFromMain(conn, selectedTaskId);
      setTasks((prev) => prev.some((entry) => entry.id === task.id && entry.updatedAt >= task.updatedAt) ? prev : upsertById(prev, task));
      if (result === "updated") saved("Updated with the latest changes");
    });
    setUpdatingTaskId(null);
  }

  async function handleWizardPreview(taskInput: CreateTaskInput): Promise<DryRunPreview | null> {
    if (!conn) return null;
    let result: DryRunPreview | null = null;
    await runAction(async () => { result = await daemonApi.previewDryRun(conn, taskInput); });
    return result;
  }

  async function handleStopTask() {
    if (!conn || !selectedTaskId) return;
    try {
      await daemonApi.stopTask(conn, selectedTaskId);
    } catch (e: unknown) {
      setError(errorMessage(e));
    }
  }

  async function handleDiscardTask(taskId: string) {
    if (!conn) return;
    await runAction(async () => {
      const { task } = await daemonApi.discardTask(conn, taskId);
      // The WebSocket may already have delivered a later state of this task.
      setTasks((prev) => prev.some((entry) => entry.id === task.id && entry.updatedAt > task.updatedAt) ? prev : upsertById(prev, task));
    });
  }

  function removeTask(taskId: string) {
    deletedTaskIdsRef.current.add(taskId);
    forget(seenStatusesRef.current, "task", taskId);
    setTasks((prev) => withoutId(prev, taskId));
    setInboxItems((prev) => prev.filter((item) => item.taskId !== taskId));
    setObservedRunsByTask((prev) => withoutKey(prev, taskId));
    setLogsByRun((prev) => (observedRunsByTask[taskId] ?? []).reduce(withoutKey, prev));
    const key = draftKey({ mode: "guide", taskId, workspaceId: selectedWsRef.current });
    setDrafts((prev) => withoutKey(prev, key));
    setSkillChips((prev) => withoutKey(prev, key));
    if (selectedTaskIdRef.current === taskId) {
      selectTask(null);
      setDetail(null);
      options.onRemoved();
    }
  }

  function removeChat(chatId: string) {
    deletedChatIdsRef.current.add(chatId);
    forget(seenStatusesRef.current, "chat", chatId);
    for (const task of tasks) if (task.chatSessionId === chatId) removeTask(task.id);
    setChats((prev) => withoutId(prev, chatId));
    setMessagesByChat((prev) => withoutKey(prev, chatId));
    setChecksByChat((prev) => withoutKey(prev, chatId));
    delete checkUpdatesRef.current[chatId];
    setStreamingByChat((prev) => withoutKey(prev, chatId));
    const key = draftKey({ mode: "chat", chatId, workspaceId: selectedWsRef.current });
    setDrafts((prev) => withoutKey(prev, key));
    setSkillChips((prev) => withoutKey(prev, key));
    if (selectedChatIdRef.current === chatId) {
      setSelectedChatId(null);
      options.onRemoved();
    }
  }

  async function handleArchiveTask(id: string, archived = true) {
    if (!conn) return;
    await runAction(async () => {
      const { task } = await daemonApi.archiveTask(conn, id, archived);
      if (deletedTaskIdsRef.current.has(id)) return;
      setTasks((prev) => prev.some((entry) => entry.id === id && entry.updatedAt >= task.updatedAt) ? prev : upsertById(prev, task));
    });
  }

  async function handleDeleteTask(id: string, confirmation: DeleteInput = {}) {
    if (!conn) return false;
    return runAction(async () => {
      await daemonApi.deleteTask(conn, id, confirmation);
      removal.current.removeTask(id);
    });
  }

  async function handleDeleteChat(id: string, confirmation: DeleteInput = {}) {
    if (!conn) return false;
    return runAction(async () => {
      await daemonApi.deleteChat(conn, id, confirmation);
      removal.current.removeChat(id);
    });
  }

  async function handleSteerTask(selection?: ModelSelection): Promise<boolean> {
    const requests = steeringRequestsRef.current;
    if (!conn || !selectedTaskId || !noteKey || !instruction.trim() || requests.has(selectedTaskId)) return false;
    const noteSkills = skillChips[noteKey];
    if (queuedNoteProblem(activeTask?.status, noteSkills?.length ?? 0, Boolean(selection))) return false;
    requests.add(selectedTaskId);
    setSteeringTaskIds(new Set(requests));
    try {
      const { runId } = activeTask?.status === "queued"
        ? await daemonApi.steerTask(conn, selectedTaskId, instruction.trim())
        : await daemonApi.steerTask(conn, selectedTaskId, instruction.trim(), noteSkills, selection);
      if (runId !== null) rememberRun(selectedTaskId, runId);
      setDrafts((prev) => clearSent(prev, noteKey, instruction));
      setSkillChips((prev) => removeSkills(prev, noteKey, skillChips[noteKey]));
      return true;
    } catch (e: unknown) {
      setError(errorMessage(e));
      return false;
    } finally {
      requests.delete(selectedTaskId);
      setSteeringTaskIds(new Set(requests));
    }
  }

  async function handleCreateComment(input: CreateDiffCommentInput) {
    if (!conn || !selectedTaskId || submittingComment) return;
    setError(null);
    setSubmittingComment(true);
    try {
      const { comment, run } = await daemonApi.createDiffComment(conn, selectedTaskId, input);
      saved(input.triggerFix ? "Sent to the agent" : "Note saved");
      if (run) rememberRun(selectedTaskId, run.id);
      if (selectedTaskIdRef.current === selectedTaskId) {
        // A WebSocket update may already contain a newer comment status.
        setDetail((prev) => prev?.comments.some((item) => item.id === comment.id) ? prev : upsertComment(prev, comment));
      }
    } catch (e: unknown) {
      setError(errorMessage(e));
      throw e;
    } finally {
      setSubmittingComment(false);
    }
  }

  async function handleFixComment(commentId: string) {
    if (!conn || !selectedTaskId || submittingComment) return;
    setSubmittingComment(true);
    await runAction(async () => {
      const { run } = await daemonApi.fixComment(conn, selectedTaskId, commentId);
      saved("Sent to the agent");
      rememberRun(selectedTaskId, run.id);
    });
    setSubmittingComment(false);
  }

  /** True when there are new or changed comments to read. */
  async function handleGetReviewComments(includeOutsiders: boolean): Promise<boolean> {
    if (!conn || !selectedTaskId || fetchingComments) return false;
    setFetchingComments(true);
    let toRead = 0;
    await runAction(async () => {
      const result = await daemonApi.getReviewComments(conn, selectedTaskId, includeOutsiders);
      const { added, updated } = result;
      toRead = added + updated;
      // The live update may not have arrived, or may be off.
      const { comments } = await daemonApi.getTaskDetail(conn, selectedTaskId);
      if (selectedTaskIdRef.current === selectedTaskId) setDetail((prev) => comments.reduce(upsertComment, prev));
      const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
      saved([
        toRead === 0 && "No new review comments",
        // Nothing at all came back: the likely reasons are not visible in the app.
        toRead === 0 && !result.skippedOutsiders && !result.outdated && "Only line comments are read, and a pending review must be submitted first",
        added > 0 && count(added, "new review comment", "new review comments"),
        updated > 0 && count(updated, "review comment changed on GitHub", "review comments changed on GitHub"),
        result.skippedOutsiders > 0 && `${result.skippedOutsiders} left out from people who are not an owner, member or collaborator`,
        result.outdated > 0 && `${result.outdated} left out on removed or changed lines`
      ].filter(Boolean).join(". "));
    });
    setFetchingComments(false);
    return toRead > 0;
  }

  async function handleGetFailedChecks() {
    if (!conn || !selectedTaskId) return null;
    setError(null);
    try {
      const { checks } = await daemonApi.getFailedChecks(conn, selectedTaskId);
      return checks;
    } catch (e: unknown) {
      setError(errorMessage(e));
      return null;
    }
  }

  async function handleFixChecks(names: string[]) {
    if (!conn || !selectedTaskId) return false;
    return runAction(async () => {
      const { run } = await daemonApi.fixChecks(conn, selectedTaskId, names);
      rememberRun(selectedTaskId, run.id);
      saved("Sent to the agent");
    });
  }

  async function handleResolveComment(commentId: string) {
    if (!conn || !selectedTaskId || submittingComment) return;
    setError(null);
    setSubmittingComment(true);
    try {
      const { comment } = await daemonApi.updateDiffComment(conn, selectedTaskId, commentId, "resolved");
      if (selectedTaskIdRef.current === selectedTaskId) setDetail((prev) => upsertComment(prev, comment));
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setSubmittingComment(false);
    }
  }

  async function handleResolveInbox(id: string, decision: "approved" | "rejected", opts?: { switchToFullAuto?: boolean }) {
    if (!conn || resolvingInboxId) return;
    const pending = inboxItems.find((item) => item.id === id);
    if (pending && pendingQuota(inboxItems, pending.taskId)) return;
    setError(null);
    setResolvingInboxId(id);
    try {
      const { item, task } = await daemonApi.resolveInboxItem(conn, id, decision, undefined, undefined, opts?.switchToFullAuto);
      updateInbox(item);
      if (decision === "approved" && opts?.switchToFullAuto) saved("Approval saved — switched to Full auto");
      else saved(decision === "approved" ? "Approval saved" : "Rejection saved");
      setTasks((prev) => {
        const existing = prev.find((entry) => entry.id === task.id);
        return existing && existing.updatedAt > task.updatedAt ? prev : upsertById(prev, task);
      });
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setResolvingInboxId(null);
    }
  }

  async function handleVerifyTask() {
    if (!conn || !selectedTaskId || !canVerify) return;
    setError(null);
    setVerifyingTaskId(selectedTaskId);
    try {
      const { artifact } = await daemonApi.verifyTask(conn, selectedTaskId);
      updateArtifact(artifact);
      const bundle = EvidenceBundlePayloadSchema.safeParse(artifact.payload);
      if (bundle.success && !checksSummary(bundle.data).ok) setVerificationFailure({ workspace: selectedWs });
    } catch (e: unknown) {
      setVerificationFailure({ workspace: selectedWs });
      setError(errorMessage(e));
    } finally {
      setVerifyingTaskId(null);
    }
  }

  async function handleCreateSpec(request: string, issue?: IssueSelection, choices: SpecChoices = {}): Promise<Artifact | null> {
    if (!conn || !selectedWs) return null;
    let created: Artifact | null = null;
    await runAction(async () => {
      if (choices.chatSessionId) await chatSaves.current.idle();
      const { spec } = await daemonApi.createSpec(conn, selectedWs, { request, issue, ...choices });
      updateSpec(spec);
      created = spec;
    });
    return created;
  }

  async function handleApproveSpec(specId: string, resolutions: Record<string, string>) {
    if (!conn) return;
    await runAction(async () => {
      const { spec } = await daemonApi.approveSpec(conn, specId, resolutions);
      updateSpec(spec);
    });
  }

  async function handleEnqueueMerge() {
    if (!conn || !selectedTaskId || enqueuingTaskId) return;
    setEnqueuingTaskId(selectedTaskId);
    await runAction(async () => {
      const { task } = await daemonApi.enqueueMerge(conn, selectedTaskId);
      // The WebSocket may already have delivered a later state of this task.
      setTasks((prev) => prev.some((entry) => entry.id === task.id && entry.updatedAt >= task.updatedAt) ? prev : upsertById(prev, task));
    });
    setEnqueuingTaskId(null);
  }

  /** Sends the task to GitHub; only called once the user has confirmed it. */
  async function handlePublish() {
    if (!conn || !selectedTaskId || publishingTaskId) return;
    setPublishingTaskId(selectedTaskId);
    await runAction(async () => {
      const { task, created } = await daemonApi.publishTask(conn, selectedTaskId);
      setTasks((prev) => prev.some((entry) => entry.id === task.id && entry.updatedAt >= task.updatedAt) ? prev : upsertById(prev, task));
      saved(created ? "Draft pull request opened" : "Pull request updated");
    });
    setPublishingTaskId(null);
  }

  async function handleOpenVsCode() {
    if (!worktreePath) return;
    try {
      await window.acpBridge.openInVsCode(worktreePath);
    } catch (e: unknown) {
      setError(errorMessage(e));
    }
  }


  const notices = taskNotices(activeDetail?.events ?? []);
  const latestRun = detailRuns?.at(-1);

  const skills = skillList?.workspaceId === selectedWs ? skillList.items : null;
  return {
    activeChecks, runningCheckId,
    handleRunCheck: (checkId: string) => handleCheck(checkId, daemonApi.runChatCheck),
    handleDismissCheck: (checkId: string) => handleCheck(checkId, daemonApi.dismissChatCheck),
    quotaNotices, handleDismissQuotaNotice, handleQuotaSwitch, handleQuotaContinue,
    conn, skills, workspaces, tasks, providers, modelCatalog, inboxItems, resolvingInboxId, verifyingTaskId, verificationFailure, selectedWs, selectedTaskId,
    profile, prompt, setPrompt, logsByRun, preview, previewing, syncingConfig, starting, steeringTaskId, steeringTaskIds, submittingComment,
    instruction, setInstruction, error, setError, memory, memoryFilter, setMemoryFilter, problems, handleSaveProblem, handleIgnoreProblem, specs, resolutionsBySpec,
    setResolutionsBySpec, enqueuingTaskId, workspaceChats, activeChat, activeTask, activeDetail, detailRuns, runIds,
    canOpenWorktree, canVerify, canStart, checkingHealth, detailFailed, reloadDetail, input, taskSelection, setTaskSelection, selectTask, invalidatePreview, selectWorkspace, selectProfile,
    handleNewChat, handleStartChat, handleBranchChat, handleChatTurn, handleQueuedChat, handleUpdateChat, handleStopChat, handleMemoryWrite, handleAddWorkspace,
    savingMainBranch, handleUpdateMainBranch,
    savingAttachedFolders, attachedFoldersError, clearAttachedFoldersError, handleUpdateAttachedFolders,
    vaultConfig, savingVaultConfig, vaultConfigError, clearVaultConfigError, handleUpdateVaultConfig,
    savingWorkspaceVault, workspaceVaultError, clearWorkspaceVaultError, handleUpdateWorkspaceVault,
    vaultSyncsByWs, vaultSyncBusy, vaultSyncError, clearVaultSyncError,
    handleStartVaultSync, handleApplyVaultSync, handleDiscardVaultSync, handleUndoVaultSync,
    handleSyncConfig, savingSetup, handleSaveProjectSetup, setupErrorWorkspaceId, handleCheckHealth, handleResetCooldown, handlePreview, handleStartTask, handleWizardPreview,
    handleStopTask, handleDiscardTask, handleArchiveTask, handleDeleteTask, handleDeleteChat, handleSteerTask, handleCreateComment, handleResolveComment, handleResolveInbox, handleVerifyTask,
    handleCreateSpec, handleApproveSpec, handleEnqueueMerge, publishingTaskId, handlePublish, fetchingComments, handleGetReviewComments,
    handleGetFailedChecks, handleFixChecks, handleFixComment, handleOpenVsCode, notices, latestRun,
    skillsRevision, refreshSkills, skillInstalls, rebaseStatus, updatingTaskId, handleRewind, handleUpdateFromMain
  };
}
