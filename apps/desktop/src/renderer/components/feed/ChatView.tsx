import { useEffect, useRef, type ReactNode } from "react";
import type { ChatMessage, Task } from "@acp/shared";
import { chatMessageText } from "@/lib/copy";
import { cn } from "@/lib/utils";
import { SkeletonLines } from "@/components/ui/skeleton";
import { EmptyState } from "./EmptyState";
import { Markdown } from "./Markdown";
import { TaskCard } from "./TaskCard";

interface ChatViewProps {
  messages: ChatMessage[];
  /** The conversation is still being read. */
  loading: boolean;
  tasks: Task[];
  streamingText: string;
  selectedTaskId: string | null;
  running: boolean;
  paused?: boolean;
  accountLabels?: Readonly<Record<string, string>>;
  taskWaitingForModel?: (taskId: string) => boolean;
  onSelectTask: (id: string) => void;
  onViewChanges: (id: string) => void;
  onSummarizeTask: (taskId: string) => void;
  onDiscardTask: (taskId: string) => void;
  onSuggest?: (text: string) => void;
  warningFor: (task: Task) => string | null;
  /** What the lead asked for in this conversation and still needs an answer. */
  requests: ReactNode[];
}

/** Only your own words get a surface; replies read as the page's text. */
const messageClasses: Record<ChatMessage["role"], string> = {
  user: "max-w-[85%] self-end rounded-xl bg-secondary px-3.5 py-2",
  assistant: "self-start",
  system: "self-center text-center text-xs text-attention"
};

const prose = "whitespace-pre-wrap break-words text-sm leading-6";

/** The conversation. Typing happens in the composer below it. */
export function ChatView(props: ChatViewProps) {
  const { messages, running, paused, requests, accountLabels = {} } = props;
  const streamingText = paused ? "" : props.streamingText;
  const feedRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    const el = feedRef.current;
    // A message just sent always comes into view.
    if (el && (stickToBottomRef.current || messages.at(-1)?.role === "user")) el.scrollTop = el.scrollHeight;
  }, [messages, streamingText, props.tasks, props.loading, requests.length]);

  // A request grows while its files are read and when it has a question.
  const requestsRef = useRef<HTMLDivElement | null>(null);
  const hasRequests = requests.length > 0;
  useEffect(() => {
    if (!requestsRef.current) return;
    const observer = new ResizeObserver(() => {
      const el = feedRef.current;
      if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(requestsRef.current);
    return () => observer.disconnect();
  }, [hasRequests]);

  if (props.loading && messages.length === 0 && !streamingText) {
    return <SkeletonLines label="Loading the conversation" className="min-h-0 flex-1 px-1 py-2" />;
  }

  if (messages.length === 0 && !streamingText && !running && !hasRequests) {
    return (
      <EmptyState title="Start the conversation" onSuggest={props.onSuggest}>
        The lead reads your repository, plans the work and starts tasks in separate copies of it.
      </EmptyState>
    );
  }

  return (
    <div
      ref={feedRef}
      tabIndex={-1}
      role="log"
      aria-label="Chat messages"
      onScroll={(e) => {
        const el = e.currentTarget;
        stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
      className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-1 py-2 outline-none"
    >
      {messages.map((message) => (
        <div key={message.id} className="flex flex-col gap-2">
          {message.role === "assistant"
            ? <Markdown text={message.content} />
            : <div className={cn(prose, messageClasses[message.role])}>{chatMessageText(message, accountLabels)}</div>}
          {message.linkedTaskIds.map((taskId) => {
            const task = props.tasks.find((entry) => entry.id === taskId);
            return task && (
              <TaskCard key={task.id} task={task} warning={props.warningFor(task)} selected={task.id === props.selectedTaskId} busy={running || Boolean(paused)}
                awaitingModel={props.taskWaitingForModel?.(task.id)}
                onOpen={() => props.onSelectTask(task.id)} onViewChanges={() => props.onViewChanges(task.id)}
                onSummarize={() => props.onSummarizeTask(task.id)} onDiscard={() => props.onDiscardTask(task.id)} />
            );
          })}
        </div>
      ))}
      {streamingText && <div aria-busy="true"><Markdown text={streamingText} /></div>}
      {running && !streamingText && <p className="self-start text-xs text-muted-foreground motion-safe:animate-pulse">Thinking...</p>}
      {/* Too long to be read out whole when it arrives. */}
      {hasRequests && <div ref={requestsRef} aria-live="off" className="flex shrink-0 flex-col gap-3">{requests}</div>}
    </div>
  );
}
