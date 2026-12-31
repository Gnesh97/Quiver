import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { useReadAloud } from "@/state/useReadAloud";
import { toast } from "sonner";
import { Copy, GitBranch, Quote } from "lucide-react";
import { githubEntityKey, type ChatMessage, type GithubEntitySummary, type Task, type TaskDiffSummary } from "@acp/shared";
import { daemonApi, type DaemonConnection } from "@/api";
import { AttachmentCards } from "@/components/AttachmentCards";
import { splitAttachmentRefs, splitDraft } from "@/lib/attachments";
import { splitMentions } from "@/lib/mention";
import { chatMessageText } from "@/lib/copy";
import { withRunProviders, type ActiveWorkersSummary } from "@/lib/active-workers";
import { attachmentChip, extractGithubEntityRefs, parseEntitySegments, type EntityParseContext } from "@/lib/entity-chips";
import { disambiguateFilePaths, isAbsoluteFilePath } from "@/lib/file-links";
import { viewOnGithub } from "@/lib/github";
import { tickTextContent } from "@/lib/live-clock";
import { deriveReplyDurationMs, formatDuration, formatFullTimestamp, formatLiveElapsed, formatMessageTimestamp, previousUserMessage } from "@/lib/time";
import { cn } from "@/lib/utils";
import { quoteAnchorTop } from "@/lib/quote";
import { Button } from "@/components/ui/button";
import { SkeletonLines } from "@/components/ui/skeleton";
import { ActiveWorkersCard } from "./ActiveWorkersCard";
import { EmptyState } from "./EmptyState";
import { EntityChip } from "./EntityChip";
import { FindBar } from "./FindBar";
import { Minimap } from "./Minimap";
import { ReadAloudBar } from "./ReadAloudBar";
import { Markdown } from "./Markdown";
import { TaskCard } from "./TaskCard";

interface ChatViewProps {
  ref?: Ref<{ find: () => void }>;
  messages: ChatMessage[];
  /** The conversation is still being read. */
  loading: boolean;
  tasks: Task[];
  streamingText: string;
  selectedTaskId: string | null;
  running: boolean;
  paused?: boolean;
  accountLabels?: Readonly<Record<string, string>>;
  conn?: DaemonConnection | null;
  workspaceId?: string | null;
  workspaceRoot?: string | null;
  vaultRoot?: string | null;
  attachedFolders?: readonly string[];
  activeWorkers?: ActiveWorkersSummary;
  empty: boolean;
  header?: ReactNode;
  companion?: ReactNode;
  companionStatus?: string;
  taskWaitingForModel?: (taskId: string) => boolean;
  onSelectTask: (id: string) => void;
  onViewChanges: (id: string) => void;
  onSummarizeTask: (taskId: string) => void;
  onDiscardTask: (taskId: string) => void;
  onSuggest?: (text: string) => void;
  onQuote?: (text: string) => void;
  onBranch?: (messageId: string) => void;
  warningFor: (task: Task) => string | null;
  /** The cards for what the lead asked for in this conversation, each with the time it was asked. */
  requests: { key: string; at: string; node: ReactNode }[];
}

/** Only your own words get a surface; replies read as the page's text. */
const messageClasses: Record<ChatMessage["role"], string> = {
  user: "max-w-[85%] self-end rounded-xl bg-secondary px-3.5 py-2",
  assistant: "self-start",
  system: "self-center text-center text-xs text-attention"
};

/**
 * The message each card stays under: the reply of the turn that asked for it. A card whose reply
 * has not come yet has no place and stays at the end.
 */
function requestPlaces(messages: ChatMessage[], requests: ChatViewProps["requests"]) {
  const places = new Map<string, ChatViewProps["requests"]>();
  const tail: ChatViewProps["requests"] = [];
  for (const request of requests) {
    let next = messages.findIndex((message) => message.createdAt >= request.at);
    // A notice, such as a change of account, can come before the reply. A stopped or failed turn has none:
    // the next reply can belong to a task summary, so the card stays at the notice.
    while (messages[next]?.role === "system" && !/^Lead turn (stopped|failed)/.test(messages[next]!.content)) next++;
    // A turn that left no reply ends where the next message of the user begins.
    const anchor = messages[next]?.role === "user" ? messages[next - 1] : messages[next];
    if (!anchor) tail.push(request);
    else places.set(anchor.id, [...(places.get(anchor.id) ?? []), request]);
  }
  return { places, tail };
}

const prose = "whitespace-pre-wrap break-words text-sm leading-6";
const attachmentContext: EntityParseContext = {};

function UserText({ workspaceId, content }: { workspaceId: string; content: string }) {
  const { text, refs } = splitDraft(content);
  return (<>
    {splitAttachmentRefs(text).map((part, index) => part.type === "attachment"
      ? <EntityChip key={index} entity={attachmentChip(part.name)} />
      : splitMentions(part.value).map((piece, at) => piece.mention
        ? <span key={`${index}-${at}`} className="rounded bg-mention-surface font-medium text-mention">{piece.value}</span>
        : piece.value))}
    {refs.length > 0 && <div className={cn(text && "mt-2")}><AttachmentCards workspaceId={workspaceId} refs={refs} /></div>}
  </>);
}

function selectedReply(feed: HTMLElement | null) {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const ancestor = range.commonAncestorContainer;
  const element = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  const reply = element?.closest("[data-assistant-reply]");
  if (!reply || !feed?.contains(reply)) return null;
  const text = selection.toString();
  if (!text.trim()) return null;
  const rect = range.getBoundingClientRect();
  const top = quoteAnchorTop(rect, feed.getBoundingClientRect());
  return top === null ? null : { text, top, left: rect.left + rect.width / 2 };
}

function messageTime(messages: ChatMessage[], index: number) {
  const message = messages[index];
  if (!message || message.role === "system") return null;
  const received = formatFullTimestamp(message.createdAt);
  const durationMs = deriveReplyDurationMs(messages, index);
  const duration = durationMs === null ? "" : formatDuration(durationMs);
  const sent = duration ? previousUserMessage(messages, index) : null;
  const title = sent
    ? `Sent ${formatFullTimestamp(sent.createdAt)} · Replied ${received} · ${duration}`
    : received;
  return (
    <time
      className={cn("text-[11px] tabular-nums text-muted-foreground", message.role === "user" ? "self-end" : "self-start")}
      dateTime={message.createdAt}
      title={title}
    >
      {formatMessageTimestamp(message.createdAt)}{duration && ` · ${duration}`}
    </time>
  );
}

/** The conversation. Typing happens in the composer below it. */
export function ChatView(props: ChatViewProps) {
  const { messages, running, paused, requests, accountLabels = {}, conn, workspaceId, workspaceRoot, vaultRoot, attachedFolders } = props;
  const streamingText = paused ? "" : props.streamingText;
  const feedRef = useRef<HTMLDivElement | null>(null);
  const [searchFeed, setSearchFeed] = useState<HTMLDivElement | null>(null);
  const [workersOpen, setWorkersOpen] = useState(false);
  const reader = useReadAloud(workspaceId, messages[0]?.chatSessionId ?? null);
  useImperativeHandle(props.ref, () => ({
    find() {
      setSearchFeed(feedRef.current);
      // Already open: take the typing back from wherever it went. A new bar focuses itself.
      document.querySelector<HTMLInputElement>('input[aria-label="Find in conversation"]')?.select();
    }
  }), []);
  const stickToBottomRef = useRef(true);
  const wasLoadingRef = useRef(props.loading);
  const turnStartRef = useRef<number | null>(null);
  const last = messages.at(-1);
  const userStart = last?.role === "user" ? Date.parse(last.createdAt) : NaN;
  if (!running || paused) {
    turnStartRef.current = null;
  } else if (turnStartRef.current === null || (wasLoadingRef.current && !props.loading)) {
    turnStartRef.current = Number.isFinite(userStart) ? userStart : (turnStartRef.current ?? Date.now());
  }
  wasLoadingRef.current = props.loading;
  const startMs = turnStartRef.current ?? 0;
  const thinkingRef = useCallback(
    tickTextContent((nowMs) => `Thinking · ${formatLiveElapsed(nowMs - startMs)}`, Boolean(running && !paused)),
    [startMs, running, paused]
  );

  const ENTITY_TTL_MS = 60_000;
  const attachedKey = attachedFolders?.join("\0") ?? "";
  const [resolvedRepo, setResolvedRepo] = useState<string | null>(null);
  const [entitySummaries, setEntitySummaries] = useState<Record<string, GithubEntitySummary>>({});
  const [batchTick, setBatchTick] = useState(0);
  const inFlightEntityKeysRef = useRef<Set<string>>(new Set());
  const fetchedEntityAtRef = useRef<Map<string, number>>(new Map());
  const activeWorkspaceRef = useRef<string | null | undefined>(workspaceId);
  const mountedRef = useRef(true);
  activeWorkspaceRef.current = workspaceId;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setResolvedRepo(null);
    setEntitySummaries({});
    setBatchTick(0);
    inFlightEntityKeysRef.current.clear();
    fetchedEntityAtRef.current.clear();
  }, [workspaceId]);

  const entityContext = useMemo<EntityParseContext | undefined>(() => {
    if (!workspaceRoot && !vaultRoot && !attachedKey) return undefined;
    return {
      workspaceRoot: workspaceRoot ?? null,
      vaultRoot: vaultRoot ?? null,
      attachedFolders: attachedKey ? attachedKey.split("\0") : [],
      defaultRepo: resolvedRepo
    };
  }, [workspaceRoot, vaultRoot, attachedKey, resolvedRepo]);

  const settledRefs = useMemo(() => {
    if (!conn || !workspaceId || running || Boolean(streamingText)) return [];
    const seen = new Set<string>();
    const refs: ReturnType<typeof extractGithubEntityRefs> = [];
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      for (const ref of extractGithubEntityRefs(message.content, resolvedRepo, Number.POSITIVE_INFINITY)) {
        const key = githubEntityKey(ref, null);
        if (seen.has(key)) continue;
        seen.add(key);
        refs.push(ref);
      }
    }
    return refs;
  }, [conn, workspaceId, running, streamingText, messages, resolvedRepo]);

  useEffect(() => {
    if (!conn || !workspaceId || running || Boolean(streamingText) || settledRefs.length === 0) return;
    const reqWorkspaceId = workspaceId;
    const now = Date.now();
    const missing = settledRefs
      .filter((ref) => {
        const key = `${reqWorkspaceId}:${githubEntityKey(ref, null)}`;
        if (inFlightEntityKeysRef.current.has(key)) return false;
        const fetchedAt = fetchedEntityAtRef.current.get(key);
        return fetchedAt === undefined || now - fetchedAt >= ENTITY_TTL_MS;
      })
      .slice(0, 15);
    if (missing.length === 0) return;
    const requestKeys = missing.map((ref) => `${reqWorkspaceId}:${githubEntityKey(ref, null)}`);
    for (const key of requestKeys) inFlightEntityKeysRef.current.add(key);
    void daemonApi.resolveGithubEntities(conn, reqWorkspaceId, { refs: missing })
      .then((res) => {
        if (!mountedRef.current || activeWorkspaceRef.current !== reqWorkspaceId) return;
        const completedAt = Date.now();
        for (const key of requestKeys) {
          inFlightEntityKeysRef.current.delete(key);
          fetchedEntityAtRef.current.set(key, completedAt);
        }
        if (res.repo) setResolvedRepo((prev) => prev ?? res.repo);
        setEntitySummaries((prev) => ({ ...prev, ...res.entities }));
        setBatchTick((tick) => tick + 1);
      })
      .catch(() => {
        if (activeWorkspaceRef.current === reqWorkspaceId) {
          for (const key of requestKeys) inFlightEntityKeysRef.current.delete(key);
        }
      });
  }, [conn, workspaceId, running, streamingText, settledRefs, batchTick]);

  const parentSuffixByPath = useMemo(() => {
    if (!entityContext) return undefined;
    const paths: string[] = [];
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      for (const segment of parseEntitySegments(message.content, entityContext)) {
        if (segment.type === "entity" && segment.entity.kind === "file" && isAbsoluteFilePath(segment.entity.path)) {
          paths.push(segment.entity.path);
        }
      }
    }
    return paths.length > 0 ? disambiguateFilePaths(paths) : undefined;
  }, [messages, entityContext]);

  const [diffSummaries, setDiffSummaries] = useState<Record<string, { version: string; summary: TaskDiffSummary }>>({});
  const fetchedDiffKeysRef = useRef<Set<string>>(new Set());
  const latestDiffVersionRef = useRef<Map<string, string>>(new Map());

  const linkedTasks = useMemo(() => {
    const ids = new Set(messages.flatMap((m) => m.linkedTaskIds));
    for (const item of props.activeWorkers?.items ?? []) ids.add(item.task.id);
    return props.tasks.filter((task) => ids.has(task.id));
  }, [messages, props.activeWorkers, props.tasks]);

  const currentDiffSummaries = useMemo(() => {
    const map: Record<string, TaskDiffSummary> = {};
    for (const task of props.tasks) {
      const entry = diffSummaries[task.id];
      if (entry && entry.version === task.updatedAt) map[task.id] = entry.summary;
    }
    return map;
  }, [diffSummaries, props.tasks]);

  useEffect(() => {
    if (!conn || linkedTasks.length === 0) return;
    for (const task of linkedTasks) {
      const version = task.updatedAt;
      latestDiffVersionRef.current.set(task.id, version);
      const key = `${conn.baseUrl}:${task.id}:${version}`;
      if (fetchedDiffKeysRef.current.has(key)) continue;
      fetchedDiffKeysRef.current.add(key);
      void daemonApi.getTaskDiffSummary(conn, task.id)
        .then((summary) => {
          if (!mountedRef.current || latestDiffVersionRef.current.get(task.id) !== version) return;
          setDiffSummaries((prev) => ({ ...prev, [task.id]: { version, summary } }));
        })
        .catch(() => {
          fetchedDiffKeysRef.current.delete(key);
        });
    }
  }, [conn, linkedTasks]);

  const [runAdapters, setRunAdapters] = useState<Record<string, string>>({});
  const askedRunsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!conn) return;
    for (const item of props.activeWorkers?.items ?? []) {
      const { id, updatedAt } = item.task;
      const key = `${conn.baseUrl}:${id}:${updatedAt}`;
      if (item.providerShort !== "AI" || runAdapters[id] || askedRunsRef.current.has(key)) continue;
      askedRunsRef.current.add(key);
      void daemonApi.getTaskDetail(conn, id)
        .then(({ runs }) => {
          const adapter = runs.at(-1)?.provider;
          if (adapter && mountedRef.current) setRunAdapters((prev) => ({ ...prev, [id]: adapter }));
        })
        .catch(() => askedRunsRef.current.delete(key));
    }
  }, [conn, props.activeWorkers, runAdapters]);

  const handleOpenFile = useCallback((filePath: string, opts?: { line?: number; column?: number }) => {
    if (!isAbsoluteFilePath(filePath)) return;
    void window.acpBridge.openFileInVsCode(filePath, opts).catch(() => {
      toast.error("Could not open file", { description: filePath });
    });
  }, []);

  const handleOpenVaultNote = useCallback((filePath: string) => {
    void window.acpBridge.openInObsidian(filePath).catch(() => {
      toast.error("Could not open note", { description: filePath });
    });
  }, []);

  const showLoading = props.loading && messages.length === 0 && !streamingText;
  const showMessages = !showLoading && !props.empty;
  const [quote, setQuote] = useState<ReturnType<typeof selectedReply>>(null);
  const canQuote = showMessages && Boolean(props.onQuote);
  useEffect(() => {
    setQuote(null);
    if (!canQuote) return;
    const update = () => setQuote(selectedReply(feedRef.current));
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [canQuote, workspaceId]);

  useEffect(() => {
    const el = feedRef.current;
    // A message just sent always comes into view.
    if (el && (stickToBottomRef.current || messages.at(-1)?.role === "user")) el.scrollTop = el.scrollHeight;
  }, [messages, streamingText, props.tasks, props.loading, showMessages, requests.length]);

  // A request grows while its files are read and when it has a question.
  const requestKeys = requests.map((request) => request.key).join();
  useEffect(() => {
    if (!showMessages || !requestKeys) return;
    const observer = new ResizeObserver(() => {
      const el = feedRef.current;
      if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    });
    for (const card of feedRef.current?.querySelectorAll("[data-request]") ?? []) observer.observe(card);
    return () => observer.disconnect();
  }, [requestKeys, showMessages]);

  const { places, tail } = requestPlaces(messages, requests);
  // Cards are siblings of the messages, so that one keeps its state when its reply arrives.
  // Too long to be read out whole when it arrives.
  const requestCard = (request: ChatViewProps["requests"][number]) => (
    <div key={`request-${request.key}`} data-request aria-live="off" className="flex shrink-0 flex-col">{request.node}</div>
  );

  const workers = props.activeWorkers && (
    <ActiveWorkersCard
      summary={withRunProviders(props.activeWorkers, runAdapters)}
      diffSummaries={currentDiffSummaries}
      onOpenTask={props.onViewChanges}
      onOpenChange={setWorkersOpen}
      companion={props.empty ? undefined : props.companion}
      companionStatus={props.companionStatus}
    />
  );
  return (
    <div className="@container relative flex min-h-0 w-full min-w-0 flex-1 flex-col">
      {props.header != null ? (
        <header className="relative z-10 flex h-12 shrink-0 items-center gap-2 border-b border-white/[0.08] bg-canvas px-4">
          <div className="flex flex-1 items-center gap-2">{props.header}</div>
          {workers}
        </header>
      ) : workers && (
        <div className="relative z-10 flex shrink-0 justify-end px-4">{workers}</div>
      )}
      {showMessages && searchFeed && <FindBar container={searchFeed} onClose={() => setSearchFeed(null)} />}
      {showLoading ? (
        <SkeletonLines label="Loading the conversation" className="mx-auto w-full max-w-[760px] min-h-0 flex-1 justify-center px-4 py-6" />
      ) : props.empty ? (
        <EmptyState companion={props.companion} title="Start the conversation" onSuggest={props.onSuggest}>
          The lead reads your repository, plans the work and starts tasks in separate copies of it.
        </EmptyState>
      ) : (
        /* The wrapper lets the minimap centre on the feed, not on the header and search bar above it. */
        <div className="relative flex min-h-0 w-full flex-1 flex-col">
        <Minimap messages={messages} feedRef={feedRef} hidden={workersOpen && Boolean(workers)} />
        <div
          ref={feedRef}
          tabIndex={-1}
          role="log"
          aria-label="Chat messages"
          onScroll={(e) => {
            setQuote(null);
            const el = e.currentTarget;
            stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          }}
          // relative: hidden labels far down the feed must not stretch the page below the chat.
          className="relative min-h-0 w-full flex-1 overflow-y-auto outline-none"
        >
          <div className="mx-auto w-full max-w-[760px] flex min-w-0 flex-col gap-6 px-4 py-6">
            {/* One list, so that a card is not built again when it gets its place. */}
            {[...messages.flatMap((message, index) => [
              <div key={message.id} className="flex flex-col gap-2">
                {message.role === "assistant"
                  ? (
                    <div data-assistant-reply>
                      <Markdown
                        text={message.content}
                        entityContext={entityContext ?? (message.content.includes("@attachment:") ? attachmentContext : undefined)}
                        entitySummaries={entitySummaries}
                        parentSuffixByPath={parentSuffixByPath}
                        onOpenGithub={viewOnGithub}
                        onOpenFile={entityContext ? handleOpenFile : undefined}
                        onOpenVaultNote={handleOpenVaultNote}
                      />
                    </div>
                  )
                  : <div className={cn(prose, messageClasses[message.role])}>
                    {message.role === "user" ? <UserText workspaceId={workspaceId ?? ""} content={message.content} />
                      : chatMessageText(message, accountLabels)}
                  </div>}
                {message.role === "assistant" ? (
                  <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                    {messageTime(messages, index)}
                    <Button type="button" size="xs" variant="ghost" onClick={() => {
                      void navigator.clipboard.writeText(message.content).catch(() => toast.error("Could not copy reply"));
                    }}>
                      <Copy /> Copy reply
                    </Button>
                    {props.onBranch && (
                      <Button type="button" size="xs" variant="ghost" onClick={() => props.onBranch?.(message.id)}>
                        <GitBranch aria-hidden="true" /> Branch from here
                      </Button>
                    )}
                    <ReadAloudBar reader={reader} messageId={message.id} markdown={message.content} />
                  </div>
                ) : messageTime(messages, index)}
                {message.linkedTaskIds.map((taskId) => {
                  const task = props.tasks.find((entry) => entry.id === taskId);
                  return task && (
                    <TaskCard key={task.id} task={task} warning={props.warningFor(task)} selected={task.id === props.selectedTaskId} busy={running || Boolean(paused)}
                      awaitingModel={props.taskWaitingForModel?.(task.id)}
                      diffSummary={diffSummaries[task.id]?.version === task.updatedAt ? diffSummaries[task.id]!.summary : null}
                      onOpen={() => props.onSelectTask(task.id)} onViewChanges={() => props.onViewChanges(task.id)}
                      onSummarize={() => props.onSummarizeTask(task.id)} onDiscard={() => props.onDiscardTask(task.id)} />
                  );
                })}
              </div>,
              ...(places.get(message.id) ?? []).map(requestCard)
            ]),
            streamingText && <div key="streaming" aria-busy="true"><Markdown text={streamingText}
              entityContext={streamingText.includes("@attachment:") ? attachmentContext : undefined} /></div>,
            running && !paused && !streamingText && (
              <p key="thinking" className="self-start text-xs tabular-nums text-muted-foreground thinking-shimmer" title={formatFullTimestamp(startMs)}>
                <span className="sr-only">Thinking</span>
                <span ref={thinkingRef} aria-hidden="true" />
              </p>
            ),
            ...tail.map(requestCard)]}
          </div>
        </div>
        </div>
      )}
      {canQuote && quote && (
        <Button
          type="button"
          size="xs"
          // The light, solid style: it lies over the reply, and a dark button reads as part of that text.
          className="fixed z-50 -translate-x-1/2 -translate-y-full shadow-[0_4px_14px_rgba(0,0,0,0.6)]"
          style={{ top: quote.top - 4, left: quote.left }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            props.onQuote?.(quote.text);
            document.getSelection()?.removeAllRanges();
            setQuote(null);
          }}
        >
          <Quote /> Quote in reply
        </Button>
      )}
    </div>
  );
}
