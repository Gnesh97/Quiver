import { useEffect, useRef } from "react";
import type { ChatMessage, Task } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { StatusDot } from "./shell/StatusDot";
import { taskStatusLabel } from "../lib/copy";

interface LeadChatPanelProps {
  messages: ChatMessage[];
  tasks: Task[];
  streamingText: string;
  selectedTaskId: string | null;
  running: boolean;
  onSelectTask: (id: string) => void;
  onSummarizeTask: (taskId: string) => void;
}

/** Only your own words get a surface; replies read as the page's text. */
const messageClasses: Record<ChatMessage["role"], string> = {
  user: "max-w-[85%] self-end rounded-xl bg-secondary px-3.5 py-2",
  assistant: "self-start",
  system: "self-center text-center text-xs text-attention"
};

const summarizable: ReadonlySet<Task["status"]> = new Set(["ready_to_merge", "done", "failed", "needs_approval"]);
const prose = "whitespace-pre-wrap break-words text-sm leading-6";

/** The conversation. Typing happens in the composer below it. */
export function LeadChatPanel(props: LeadChatPanelProps) {
  const { messages, streamingText, running } = props;
  const feedRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    const el = feedRef.current;
    // A message just sent always comes into view.
    if (el && (stickToBottomRef.current || messages.at(-1)?.role === "user")) el.scrollTop = el.scrollHeight;
  }, [messages, streamingText, props.tasks]);

  return (
    <div
      ref={feedRef}
      role="log"
      aria-label="Chat messages"
      onScroll={(e) => {
        const el = e.currentTarget;
        stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
      className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-1 py-2"
    >
      {messages.length === 0 && !streamingText && <p className="m-auto text-muted-foreground">Write the first message below.</p>}
      {messages.map((message) => (
        <div key={message.id} className="flex flex-col gap-2">
          <div className={cn(prose, messageClasses[message.role])}>{message.content}</div>
          {message.linkedTaskIds.map((taskId) => {
            const task = props.tasks.find((entry) => entry.id === taskId);
            if (!task) return null;
            const status = taskStatusLabel(task.status);
            return (
              <div key={task.id} className={cn("flex items-center gap-2 rounded-lg border bg-card py-1.5 pr-1.5 pl-3 text-[13px]", task.id === props.selectedTaskId && "border-ring/60")}>
                <button type="button" onClick={() => props.onSelectTask(task.id)} title={task.prompt} aria-pressed={task.id === props.selectedTaskId}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline-2 focus-visible:outline-ring">
                  <StatusDot tone={status.tone} label={status.label} />
                  <span className="truncate">{task.prompt}</span>
                  <span className="ml-auto shrink-0 text-xs text-subtle-foreground">{status.label}</span>
                </button>
                {summarizable.has(task.status) && (
                  <Button size="xs" variant="ghost" disabled={running} onClick={() => props.onSummarizeTask(task.id)}>Summarize in chat</Button>
                )}
              </div>
            );
          })}
        </div>
      ))}
      {streamingText && <div aria-busy="true" className={cn(prose, "self-start")}>{streamingText}</div>}
      {running && !streamingText && <p className="self-start text-xs text-muted-foreground motion-safe:animate-pulse">Thinking...</p>}
    </div>
  );
}
