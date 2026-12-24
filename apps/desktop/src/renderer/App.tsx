import { useCallback, useEffect, useRef, useState } from "react";
import { TASK_PROFILES, WsServerMessageSchema } from "@acp/shared";
import type { Artifact, ChatMessage, ChatSession, CreateDiffCommentInput, CreateMemoryInput, CreateTaskInput, DiffComment, DryRunPreview, Event, InboxItem, MemoryItem, ProviderState, Task, TaskProfileId, TaskStatus, UpdateChatSessionInput, Workspace } from "@acp/shared";
import { daemonApi, type DaemonConnection } from "./api";
import { ChatSidebar, type SidebarMode } from "./components/ChatSidebar";
import { CommandPalette } from "./components/CommandPalette";
import { DiffViewer } from "./components/DiffViewer";
import { DryRunCard } from "./components/DryRunCard";
import { EvidenceBundlePanel } from "./components/EvidenceBundlePanel";
import { InboxPanel } from "./components/InboxPanel";
import { LeadChatPanel } from "./components/LeadChatPanel";
import { MemoryPanel, type MemoryFilter } from "./components/MemoryPanel";
import { SetupWizard } from "./components/SetupWizard";
import { SpecPanel } from "./components/SpecPanel";
import { TaskSidebar } from "./components/TaskSidebar";
import { TopBar } from "./components/TopBar";
import { WorktreeTerminal } from "./components/WorktreeTerminal";
import { mergeRunLogs, type LogLine } from "./lib/log-merge";
import { taskNotices, upsertEvent } from "./lib/notices";
import { upsertSpec } from "./lib/spec";

type TaskDetail = Awaited<ReturnType<typeof daemonApi.getTaskDetail>>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function upsertProvider(providers: ProviderState[], provider: ProviderState): ProviderState[] {
  return providers.some((p) => p.membershipId === provider.membershipId)
    ? providers.map((p) => p.membershipId === provider.membershipId ? provider : p)
    : [...providers, provider];
}

function upsertComment(detail: TaskDetail | null, comment: DiffComment): TaskDetail | null {
  if (!detail || detail.task.id !== comment.taskId) return detail;
  const comments = detail.comments.some((item) => item.id === comment.id)
    ? detail.comments.map((item) => item.id === comment.id ? comment : item)
    : [...detail.comments, comment];
  return { ...detail, comments };
}

function upsertById<T extends { id: string }>(items: T[], item: T): T[] {
  return items.some((entry) => entry.id === item.id)
    ? items.map((entry) => entry.id === item.id ? item : entry)
    : [...items, item];
}

function upsertInboxItem(items: InboxItem[], item: InboxItem): InboxItem[] {
  const existing = items.find((entry) => entry.id === item.id);
  if (existing && existing.status !== "pending" && item.status === "pending") return items;
  return upsertById(items, item);
}

// A slow HTTP response must not overwrite a newer WebSocket update.
function upsertNewest<T extends { id: string; updatedAt: string }>(items: T[], item: T): T[] {
  return items.some((entry) => entry.id === item.id && entry.updatedAt > item.updatedAt) ? items : upsertById(items, item);
}

function mergeMessages(byChat: Record<string, ChatMessage[]>, chatId: string, incoming: ChatMessage[]): Record<string, ChatMessage[]> {
  const current = byChat[chatId] ?? [];
  const fresh = incoming.filter((message) => !current.some((entry) => entry.id === message.id));
  if (fresh.length === 0) return byChat;
  return { ...byChat, [chatId]: [...current, ...fresh].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) };
}

function withoutKey(record: Record<string, string>, key: string): Record<string, string> {
  if (!(key in record)) return record;
  const { [key]: _removed, ...rest } = record;
  return rest;
}

const noMessages: ChatMessage[] = [];
const emptyMemoryFilter: MemoryFilter = { q: "", includeSuperseded: false };

const notificationTitles:Partial<Record<TaskStatus, string>> = {
  done: "Task completed",
  failed: "Task failed",
  needs_approval: "Approval required",
  ready_to_merge: "Ready to merge"
};

export function App() {
  const [conn, setConn] = useState<DaemonConnection | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [providers, setProviders] = useState<ProviderState[]>([]);
  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  const [resolvingInboxId, setResolvingInboxId] = useState<string | null>(null);
  const [verifyingTaskId, setVerifyingTaskId] = useState<string | null>(null);
  const [selectedWs, setSelectedWs] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const selectedTaskIdRef = useRef<string | null>(null);
  const logPreRef = useRef<HTMLPreElement | null>(null);
  const stickToBottomRef = useRef(true);
  const taskStatusesRef = useRef<Record<string, TaskStatus>>({});
  const nextOffsetByRunRef = useRef<Record<string, number>>({});
  const [profile, setProfile] = useState<TaskProfileId>("quick_fix");
  const [prompt, setPrompt] = useState("");
  const [logsByRun, setLogsByRun] = useState<Record<string, LogLine[]>>({});
  const [observedRunsByTask, setObservedRunsByTask] = useState<Record<string, string[]>>({});
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  // Preserve live updates that arrive before the selected task's detail response.
  const detailUpdatesRef = useRef<{ inboxItems: InboxItem[]; artifacts: Artifact[]; events: Event[] }>({ inboxItems: [], artifacts: [], events: [] });
  const [preview, setPreview] = useState<{ input: CreateTaskInput; result: DryRunPreview; revision: number } | null>(null);
  const previewRevisionRef = useRef(0);
  const [previewing, setPreviewing] = useState(false);
  const [syncingConfig, setSyncingConfig] = useState(false);
  const [starting, setStarting] = useState(false);
  const [steering, setSteering] = useState(false);
  const [submittingComment, setSubmittingComment] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>("chats");
  const [chats, setChats] = useState<ChatSession[]>([]);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [messagesByChat, setMessagesByChat] = useState<Record<string, ChatMessage[]>>({});
  const [streamingByChat, setStreamingByChat] = useState<Record<string, string>>({});
  const [draftByChat, setDraftByChat] = useState<Record<string, string>>({});
  const [memory, setMemory] = useState<{ workspaceId: string; items: MemoryItem[] }>({ workspaceId: "", items: [] });
  const [memoryFilter, setMemoryFilter] = useState<MemoryFilter>(emptyMemoryFilter);
  const [memoryRevision, setMemoryRevision] = useState(0);
  const [specs, setSpecs] = useState<Artifact[]>([]);
  const [resolutionsBySpec, setResolutionsBySpec] = useState<Record<string, Record<string, string>>>({});
  const [enqueuingTaskId, setEnqueuingTaskId] = useState<string | null>(null);

  const workspaceChats = chats.filter((chat) => chat.workspaceId === selectedWs)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const activeChat = workspaceChats.find((chat) => chat.id === selectedChatId);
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

  const selectTask = useCallback((taskId: string) => {
    if (selectedTaskIdRef.current !== taskId) {
      setTerminalOpen(false);
      setInstruction("");
      stickToBottomRef.current = true;
      detailUpdatesRef.current = { inboxItems: [], artifacts: [], events: [] };
    }
    selectedTaskIdRef.current = taskId;
    setSelectedTaskId(taskId);
  }, []);

  const updateInbox = useCallback((item: InboxItem) => {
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
    if (event.taskId !== selectedTaskIdRef.current || taskNotices([event]).length === 0) return;
    detailUpdatesRef.current = { ...detailUpdatesRef.current, events: upsertEvent(detailUpdatesRef.current.events, event) };
    setDetail((prev) => prev?.task.id === event.taskId ? { ...prev, events: upsertEvent(prev.events, event) } : prev);
  }, []);

  const updateChatSession = useCallback((session: ChatSession) => {
    setChats((prev) => upsertNewest(prev, session));
    // No membership while running means a failover: drop the failed attempt's partial text.
    if (session.status !== "running" || !session.membershipId) setStreamingByChat((prev) => withoutKey(prev, session.id));
  }, []);

  const addChatMessage = useCallback((message: ChatMessage) => {
    setMessagesByChat((prev) => mergeMessages(prev, message.chatSessionId, [message]));
    if (message.role !== "user") setStreamingByChat((prev) => withoutKey(prev, message.chatSessionId));
  }, []);

  const rememberRun = useCallback((taskId: string, runId: string) => {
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

  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    window.acpBridge
      .getDaemonConnection()
      .then(async (c) => {
        if (cancelled) return;
        setConn(c);
        const [{ workspaces: wsList }, { tasks: taskList }, { providers: providerList }, { items: pendingInbox }] = await Promise.all([
          daemonApi.listWorkspaces(c),
          daemonApi.listTasks(c),
          daemonApi.listProviders(c),
          daemonApi.listInbox(c, "pending")
        ]);
        if (cancelled) return;
        setWorkspaces(wsList);
        setTasks(taskList);
        setProviders(providerList);
        setInboxItems(pendingInbox);
        taskStatusesRef.current = Object.fromEntries(taskList.map((task) => [task.id, task.status]));
        if (wsList[0]) setSelectedWs(wsList[0].id);
        else {
          setPaletteOpen(false);
          setWizardOpen(true);
        }
        if (taskList[0]) selectTask(taskList[0].id);

        ws = new WebSocket(c.wsUrl);
        // A health check that finished before the socket opened was not broadcast to it.
        ws.onopen = () => {
          daemonApi.listProviders(c)
            .then(({ providers: list }) => { if (!cancelled) setProviders(list); })
            .catch((e: unknown) => { if (!cancelled) setError(errorMessage(e)); });
        };
        ws.onerror = () => {
          if (!cancelled) setError("WebSocket connection to daemon failed");
        };
        ws.onmessage = (evt) => {
          if (cancelled) return;
          try {
            const msg = WsServerMessageSchema.parse(JSON.parse(String(evt.data)));
            if (msg.kind === "task.updated") {
              const previousStatus = taskStatusesRef.current[msg.task.id];
              taskStatusesRef.current[msg.task.id] = msg.task.status;
              setTasks((prev) => [msg.task, ...prev.filter((task) => task.id !== msg.task.id)]);
              const title = notificationTitles[msg.task.status];
              if (previousStatus !== msg.task.status && title) {
                void window.acpBridge.notify({
                  title,
                  body: msg.task.prompt
                }).catch((e: unknown) => {
                  if (!cancelled) setError(errorMessage(e));
                });
              }
            } else if (msg.kind === "chat.session.updated") {
              updateChatSession(msg.session);
            } else if (msg.kind === "chat.message.created") {
              addChatMessage(msg.message);
            } else if (msg.kind === "chat.chunk") {
              setStreamingByChat((prev) => ({
                ...prev,
                [msg.chatSessionId]: prev[msg.chatSessionId] ? `${prev[msg.chatSessionId]}\n${msg.text}` : msg.text
              }));
            } else if (msg.kind === "memory.updated") {
              // Refetch so the active search and superseded filter stay server-accurate.
              setMemoryRevision((revision) => revision + 1);
            } else if (msg.kind === "provider.updated") {
              setProviders((prev) => upsertProvider(prev, msg.provider));
            } else if (msg.kind === "providers.synced") {
              setProviders(msg.providers);
            } else if (msg.kind === "diff.comment.updated" && msg.comment.taskId === selectedTaskIdRef.current) {
              setDetail((prev) => upsertComment(prev, msg.comment));
            } else if (msg.kind === "inbox.updated") {
              updateInbox(msg.item);
            } else if (msg.kind === "artifact.created" || msg.kind === "artifact.updated") {
              if (msg.artifact.kind === "spec") setSpecs((prev) => upsertSpec(prev, msg.artifact));
              else updateArtifact(msg.artifact);
            } else if (msg.kind === "run.chunk" && msg.taskId === selectedTaskIdRef.current) {
              rememberRun(msg.taskId, msg.runId);
              setLogsByRun((prev) => mergeRunLogs(prev, msg.runId, [
                { offset: msg.offset, stream: msg.stream, line: msg.line }
              ]));
            } else if (msg.kind === "resync.required") {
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
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
      ws?.close();
    };
  }, [hydrateRun, rememberRun, selectTask, updateInbox, updateArtifact, addNotice, updateChatSession, addChatMessage]);

  useEffect(() => {
    if (!conn || !selectedTaskId) return;
    let cancelled = false;
    daemonApi.getTaskDetail(conn, selectedTaskId)
      .then((taskDetail) => {
        if (cancelled || selectedTaskIdRef.current !== selectedTaskId) return;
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
        if (!cancelled) setError(errorMessage(e));
      });
    return () => { cancelled = true; };
  }, [conn, selectedTaskId, activeTask?.status, activeTask?.runCount, activeTask?.handoffCount, observedRunIds, activeTaskWorkspace]);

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
    daemonApi.listChats(conn, selectedWs)
      .then(({ sessions }) => { if (!cancelled) setChats((prev) => sessions.reduce(upsertNewest, prev)); })
      .catch((e: unknown) => { if (!cancelled) setError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [conn, selectedWs]);

  useEffect(() => {
    if (!conn || !selectedWs) return;
    let cancelled = false;
    daemonApi.listSpecs(conn, selectedWs)
      .then((result) => { if (!cancelled) setSpecs((prev) => result.specs.reduce(upsertSpec, prev)); })
      .catch((e: unknown) => { if (!cancelled) setError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [conn, selectedWs]);

  useEffect(() => {
    if (!conn || !selectedWs) return;
    let cancelled = false;
    daemonApi.listMemory(conn, selectedWs, { q: memoryFilter.q.trim(), includeSuperseded: memoryFilter.includeSuperseded })
      .then(({ items }) => { if (!cancelled) setMemory({ workspaceId: selectedWs, items }); })
      .catch((e: unknown) => { if (!cancelled) setError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [conn, selectedWs, memoryFilter, memoryRevision]);

  useEffect(() => {
    if (!conn || !selectedChatId) return;
    let cancelled = false;
    daemonApi.getChatDetail(conn, selectedChatId)
      .then(({ session, messages, tasks: linked }) => {
        if (cancelled) return;
        updateChatSession(session);
        setMessagesByChat((prev) => mergeMessages(prev, session.id, messages));
        setTasks((prev) => linked.reduce(upsertNewest, prev));
      })
      .catch((e: unknown) => { if (!cancelled) setError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [conn, selectedChatId, updateChatSession]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (!wizardOpen) setPaletteOpen((prev) => !prev);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [wizardOpen]);

  function invalidatePreview() {
    previewRevisionRef.current += 1;
    setPreview(null);
  }

  function selectWorkspace(id: string) {
    setSelectedWs(id);
    setMemoryFilter(emptyMemoryFilter);
    invalidatePreview();
  }

  function selectProfile(id: TaskProfileId) {
    setProfile(id);
    invalidatePreview();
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

  function handleNewChat() {
    if (!conn || !selectedWs) return;
    void runAction(async () => {
      const { session } = await daemonApi.createChat(conn, selectedWs, { title: "New Chat", autoWake: false });
      updateChatSession(session);
      setSelectedChatId(session.id);
    });
  }

  function handleChatTurn(turn: () => ReturnType<typeof daemonApi.sendChatMessage>): Promise<boolean> {
    return runAction(async () => {
      const { session, message } = await turn();
      addChatMessage(message);
      updateChatSession(session);
    });
  }

  function handleUpdateChat(chatId: string, patch: UpdateChatSessionInput) {
    if (!conn) return;
    void runAction(async () => updateChatSession((await daemonApi.updateChat(conn, chatId, patch)).session));
  }

  function handleStopChat(chatId: string) {
    if (!conn) return;
    void runAction(async () => { await daemonApi.stopChat(conn, chatId); });
  }

  async function handleMemoryWrite(write: (c: DaemonConnection) => Promise<unknown>): Promise<boolean> {
    if (!conn) return false;
    return runAction(async () => {
      await write(conn);
      setMemoryRevision((revision) => revision + 1);
    });
  }

  async function handleAddWorkspace() {
    if (!conn) return;
    setError(null);
    try {
      const folder = await window.acpBridge.selectFolder();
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

  async function handleSyncConfig(allowBootstrapCommands?: boolean) {
    if (!conn || !selectedWs || syncingConfig) return;
    setError(null);
    setSyncingConfig(true);
    try {
      const { workspace } = await daemonApi.syncWorkspaceConfig(conn, selectedWs, allowBootstrapCommands);
      setWorkspaces((prev) => prev.map((w) => (w.id === workspace.id ? workspace : w)));
      invalidatePreview();
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setSyncingConfig(false);
    }
  }

  async function handleCheckHealth() {
    if (!conn) return;
    setError(null);
    try {
      const { providers: updated } = await daemonApi.runHealthCheck(conn);
      setProviders(updated);
    } catch (e: unknown) {
      setError(errorMessage(e));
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

  const input = { workspaceId: selectedWs, prompt: prompt.trim(), profile };
  const canStart = Boolean(conn && selectedWs && input.prompt && !starting && !previewing);

  async function handlePreview() {
    if (!conn || !canStart) return;
    setError(null);
    setPreviewing(true);
    const revision = ++previewRevisionRef.current;
    try {
      const result = await daemonApi.previewDryRun(conn, input);
      if (revision === previewRevisionRef.current) setPreview({ input, result, revision });
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setPreviewing(false);
    }
  }

  async function handleStartTask(taskInput: CreateTaskInput = input): Promise<string | null> {
    if (!conn || !taskInput.workspaceId || !taskInput.prompt.trim() || starting) return null;
    setError(null);
    setStarting(true);
    try {
      const { task, run } = await daemonApi.createTask(conn, taskInput);
      taskStatusesRef.current[task.id] ??= task.status;
      // The WebSocket may have already delivered a newer task update.
      setTasks((prev) => prev.some((t) => t.id === task.id) ? prev : [task, ...prev]);
      selectTask(task.id);
      if (run) rememberRun(task.id, run.id);
      setPrompt((current) => current.trim() === taskInput.prompt ? "" : current);
      invalidatePreview();
      return task.id;
    } catch (e: unknown) {
      setError(errorMessage(e));
      return null;
    } finally {
      setStarting(false);
    }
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

  async function handleSteerTask() {
    if (!conn || !selectedTaskId || !instruction.trim() || steering) return;
    setSteering(true);
    try {
      const { runId } = await daemonApi.steerTask(conn, selectedTaskId, instruction.trim());
      rememberRun(selectedTaskId, runId);
      if (selectedTaskIdRef.current === selectedTaskId) setInstruction("");
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setSteering(false);
    }
  }

  async function handleCreateComment(input: CreateDiffCommentInput) {
    if (!conn || !selectedTaskId || submittingComment) return;
    setError(null);
    setSubmittingComment(true);
    try {
      const { comment, run } = await daemonApi.createDiffComment(conn, selectedTaskId, input);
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

  async function handleResolveInbox(id: string, decision: "approved" | "rejected") {
    if (!conn || resolvingInboxId) return;
    setError(null);
    setResolvingInboxId(id);
    try {
      const { item, task } = await daemonApi.resolveInboxItem(conn, id, decision);
      updateInbox(item);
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
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setVerifyingTaskId(null);
    }
  }

  async function handleCreateSpec(request: string): Promise<Artifact | null> {
    if (!conn || !selectedWs) return null;
    let created: Artifact | null = null;
    await runAction(async () => {
      const { spec } = await daemonApi.createSpec(conn, selectedWs, { request });
      setSpecs((prev) => upsertSpec(prev, spec));
      created = spec;
    });
    return created;
  }

  async function handleApproveSpec(specId: string, resolutions: Record<string, string>) {
    if (!conn) return;
    await runAction(async () => {
      const { spec } = await daemonApi.approveSpec(conn, specId, resolutions);
      setSpecs((prev) => upsertSpec(prev, spec));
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

  async function handleOpenVsCode() {
    if (!worktreePath) return;
    try {
      await window.acpBridge.openInVsCode(worktreePath);
    } catch (e: unknown) {
      setError(errorMessage(e));
    }
  }

  function toggleTerminal() {
    if (canOpenWorktree) setTerminalOpen((prev) => !prev);
  }

  const notices = taskNotices(activeDetail?.events ?? []);
  const latestRun = detailRuns?.at(-1);
  const logText = runIds.map((runId, index) => {
    const run = detailRuns?.find((entry) => entry.id === runId);
    const meta = [run?.membershipId ?? run?.provider ?? runId, run?.model, run?.effort].filter(Boolean).join(" · ");
    const header = `--- ${run?.handoffFromRunId ? "Handoff → " : ""}Run ${index + 1} (${meta}) ---`;
    return [header, ...(logsByRun[runId] ?? []).map((entry) => `[${entry.stream}] ${entry.line}`)].join("\n");
  }).join("\n\n");

  useEffect(() => {
    const el = logPreRef.current;
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [logText, selectedTaskId, sidebarMode]);

  return (
    <div className="flex h-screen flex-col bg-zinc-950 font-sans text-sm text-zinc-200">
      <TopBar
        workspaces={workspaces}
        selectedWorkspaceId={selectedWs}
        providers={providers}
        syncingConfig={syncingConfig}
        onSelectWorkspace={selectWorkspace}
        onAddWorkspace={handleAddWorkspace}
        onSyncConfig={handleSyncConfig}
        onOpenPalette={() => setPaletteOpen(true)}
        onCheckHealth={handleCheckHealth}
        onResetCooldown={handleResetCooldown}
      />
      {conn?.outdated && (
        <div role="status" className="mx-3 mt-2 rounded border border-amber-700 bg-amber-950 px-3 py-2 text-amber-200">
          The daemon is from another version of the app. When running tasks are finished, choose File &gt; Stop Daemon &amp; Quit, then start the app again.
        </div>
      )}
      {error && (
        <div role="alert" className="mx-3 mt-2 flex items-center gap-2 rounded border border-rose-700 bg-rose-950 px-3 py-2 text-rose-200">
          <span className="flex-1 break-all">{error}</span>
          <button onClick={() => setError(null)} aria-label="Dismiss error" className="text-rose-300 hover:text-white">Dismiss</button>
        </div>
      )}
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,3fr)_minmax(0,5fr)_minmax(0,4fr)]">
        <div className="flex min-h-0 min-w-0 flex-col [&>aside]:flex-1">
          {inboxItems.length > 0 && (
            <InboxPanel items={inboxItems} resolvingId={resolvingInboxId}
              onResolve={handleResolveInbox} onSelectTask={selectTask} />
          )}
          <ChatSidebar mode={sidebarMode} onModeChange={setSidebarMode} canCreate={Boolean(conn && selectedWs)}
            chats={workspaceChats} selectedChatId={selectedChatId} tasks={tasks} selectedTaskId={selectedTaskId}
            onNewChat={handleNewChat} onSelectChat={setSelectedChatId} onSelectTask={selectTask}>
            <TaskSidebar tasks={tasks} selectedTaskId={selectedTaskId} onSelectTask={selectTask} />
          </ChatSidebar>
        </div>
        <main className="flex min-h-0 min-w-0 flex-col gap-3 border-r border-zinc-800 p-3">
          {/* Stays mounted so a typed request and resolutions survive a mode switch. */}
          <div className={sidebarMode === "specs" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
            <SpecPanel key={selectedWs} specs={specs.filter((spec) => spec.workspaceId === selectedWs)}
              canCreate={Boolean(conn && selectedWs)} onCreate={handleCreateSpec} onApprove={handleApproveSpec}
              inputsBySpec={resolutionsBySpec}
              onInput={(specId, id, text) => setResolutionsBySpec((prev) => ({ ...prev, [specId]: { ...prev[specId], [id]: text } }))} />
          </div>
          {sidebarMode === "specs" ? null : sidebarMode === "chats" ? (
            activeChat && conn ? (
              <LeadChatPanel
                key={activeChat.id}
                session={activeChat}
                draft={draftByChat[activeChat.id] ?? ""}
                onDraftChange={(update) => setDraftByChat((prev) => ({ ...prev, [activeChat.id]: update(prev[activeChat.id] ?? "") }))}
                messages={messagesByChat[activeChat.id] ?? noMessages}
                tasks={tasks}
                providers={providers}
                streamingText={streamingByChat[activeChat.id] ?? ""}
                selectedTaskId={selectedTaskId}
                onSend={(content) => handleChatTurn(() => daemonApi.sendChatMessage(conn, activeChat.id, content))}
                onStop={() => handleStopChat(activeChat.id)}
                onUpdateSession={(patch) => handleUpdateChat(activeChat.id, patch)}
                onSelectTask={selectTask}
                onSummarizeTask={(taskId) => void handleChatTurn(() => daemonApi.summarizeTaskInChat(conn, activeChat.id, taskId))}
              />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded border border-dashed border-zinc-800 text-zinc-400">
                <p>Select a chat or start a new one.</p>
                <button disabled={!conn || !selectedWs} onClick={handleNewChat}
                  className="rounded border border-cyan-700 bg-cyan-950 px-3 py-1.5 text-cyan-100 hover:bg-cyan-900 disabled:opacity-40">
                  + New Chat
                </button>
              </div>
            )
          ) : (<>
          <div className="flex flex-wrap items-center gap-1.5" aria-label="Task profile">
            {Object.values(TASK_PROFILES).map((preset) => (
              <button
                key={preset.id}
                title={preset.description}
                aria-pressed={profile === preset.id}
                onClick={() => selectProfile(preset.id)}
                className={`rounded border px-2 py-1 text-xs ${profile === preset.id ? "border-cyan-700 bg-cyan-950 text-cyan-100" : "border-zinc-700 text-zinc-400 hover:bg-zinc-800"}`}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <textarea
            aria-label="Task prompt"
            className="min-h-20 resize-y rounded border border-zinc-700 bg-zinc-900 px-3 py-2"
            placeholder="Describe the task for the isolated worktree..."
            value={prompt}
            onChange={(e) => { setPrompt(e.target.value); invalidatePreview(); }}
          />
          <div className="flex gap-2">
            <button disabled={!canStart} onClick={handlePreview}
              className="rounded border border-zinc-700 px-3 py-1.5 hover:bg-zinc-800 disabled:opacity-40">
              {previewing ? "Previewing..." : "Preview"}
            </button>
            <button disabled={!canStart} onClick={() => handleStartTask()}
              className="rounded bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500 disabled:opacity-40">
              {starting ? "Starting..." : "Run"}
            </button>
            <button disabled={activeTask?.status !== "running" && activeTask?.status !== "queued" && !activeTask?.mergeQueuedAt} onClick={handleStopTask}
              className="ml-auto rounded bg-rose-700 px-3 py-1.5 font-medium hover:bg-rose-600 disabled:opacity-40">
              Stop
            </button>
          </div>
          {preview && (
            <div className="max-h-[45%] shrink-0 overflow-auto">
              <DryRunCard
                key={preview.revision}
                preview={preview.result}
                starting={starting}
                onCancel={invalidatePreview}
                onConfirm={(override) => handleStartTask({
                  ...preview.input,
                  membershipId: preview.result.selectedMembershipId ?? undefined,
                  ...(override ? { override } : {})
                })}
              />
            </div>
          )}
          <section className="flex min-h-0 flex-1 flex-col rounded border border-zinc-800">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2 text-xs">
              <h2 className="font-medium text-zinc-400">Live Log</h2>
              {latestRun && (
                <span className="font-mono text-zinc-300">
                  {[latestRun.membershipId ?? latestRun.provider, latestRun.model ?? "default", latestRun.effort].filter(Boolean).join(" · ")}
                </span>
              )}
            </div>
            <pre
              ref={logPreRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
              }}
              className="flex-1 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-xs text-zinc-200"
            >
              {logText || "No logs yet."}
            </pre>
          </section>
          {activeTask?.status === "running" && (
            <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void handleSteerTask(); }}>
              <input
                className="min-w-0 flex-1 rounded border border-zinc-700 bg-zinc-900 px-3 py-2"
                aria-label="Steering instruction"
                placeholder="Steer the running task..."
                value={instruction}
                maxLength={4000}
                onChange={(event) => setInstruction(event.target.value)}
              />
              <button type="submit" disabled={steering || !instruction.trim()}
                className="rounded border border-cyan-700 bg-cyan-950 px-3 py-2 font-medium text-cyan-100 disabled:opacity-40">
                {steering ? "Steering..." : "Steer"}
              </button>
            </form>
          )}
          </>)}
        </main>
        <aside className="flex min-h-0 min-w-0 flex-col gap-3 p-3" aria-label="Worktree">
          {notices.length > 0 && (
            <section aria-label="Task notices" className="max-h-40 shrink-0 space-y-2 overflow-auto rounded border border-amber-700 bg-amber-950 p-2 text-xs text-amber-200">
              {notices.map(({ id, text }) => <p key={id} className="whitespace-pre-wrap break-words">{text}</p>)}
            </section>
          )}
          <DiffViewer
            key={selectedTaskId}
            diff={activeDetail?.diff ?? ""}
            canOpenWorktree={canOpenWorktree}
            terminalOpen={terminalOpen && canOpenWorktree}
            comments={activeDetail?.comments ?? []}
            canComment={Boolean(canOpenWorktree && activeTask && activeTask.status !== "running")}
            submittingComment={submittingComment}
            onOpenVsCode={handleOpenVsCode}
            onToggleTerminal={toggleTerminal}
            onCreateComment={handleCreateComment}
            onResolveComment={handleResolveComment}
          />
          {selectedTaskId && (
            <EvidenceBundlePanel artifacts={activeDetail?.artifacts ?? []} canVerify={canVerify}
              verifying={verifyingTaskId === selectedTaskId || activeTask?.status === "verifying"}
              onVerify={handleVerifyTask}
              canEnqueueMerge={Boolean(activeTask?.status === "ready_to_merge" && activeTask.worktreePath && !activeTask.mergeQueuedAt)}
              mergeBlocker={activeDetail?.mergeBlocker ?? null}
              enqueuing={enqueuingTaskId === selectedTaskId} onEnqueueMerge={handleEnqueueMerge} />
          )}
          {selectedWs && (
            <MemoryPanel
              key={selectedWs}
              items={memory.workspaceId === selectedWs ? memory.items : []}
              filter={memoryFilter}
              onFilterChange={setMemoryFilter}
              onAdd={(body) => handleMemoryWrite((c) => daemonApi.addMemory(c, selectedWs, body))}
              onSupersede={(id, body: CreateMemoryInput) => handleMemoryWrite((c) => daemonApi.supersedeMemory(c, id, body))}
            />
          )}
          {terminalOpen && conn && selectedTaskId && canOpenWorktree && (
            <div className="flex h-2/5 min-h-0 shrink-0">
              <WorktreeTerminal conn={conn} taskId={selectedTaskId} />
            </div>
          )}
        </aside>
      </div>
      {wizardOpen && (
        <SetupWizard
          providers={providers}
          workspaces={workspaces}
          workspaceId={selectedWs}
          tasks={tasks}
          detail={activeDetail}
          error={error}
          starting={starting}
          onClearError={() => setError(null)}
          onCheckHealth={handleCheckHealth}
          onAddWorkspace={handleAddWorkspace}
          onPreview={handleWizardPreview}
          onStart={handleStartTask}
          onClose={() => setWizardOpen(false)}
        />
      )}
      {paletteOpen && (
        <CommandPalette
          workspaces={workspaces}
          onSelectWorkspace={selectWorkspace}
          onSelectProfile={selectProfile}
          onOpenVsCode={handleOpenVsCode}
          onToggleTerminal={toggleTerminal}
          onCheckHealth={handleCheckHealth}
          canOpenWorktree={canOpenWorktree}
          onClose={() => setPaletteOpen(false)}
        />
      )}
    </div>
  );
}
