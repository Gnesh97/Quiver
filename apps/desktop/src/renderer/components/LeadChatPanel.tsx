import { useEffect, useRef } from "react";
import type { ChatMessage, ChatSession, ProviderState, Task, UpdateChatSessionInput } from "@acp/shared";
import { StatusDot } from "./shell/StatusDot";
import { taskStatusLabel } from "../lib/copy";

interface LeadChatPanelProps {
  session: ChatSession;
  messages: ChatMessage[];
  tasks: Task[];
  providers: ProviderState[];
  streamingText: string;
  selectedTaskId: string | null;
  /** Kept by the parent so a failed send is not lost when this panel unmounts. */
  draft: string;
  onDraftChange: (update: (current: string) => string) => void;
  onSend: (content: string) => Promise<boolean>;
  onStop: () => void;
  onUpdateSession: (patch: UpdateChatSessionInput) => void;
  onSelectTask: (id: string) => void;
  onSummarizeTask: (taskId: string) => void;
}

const bubbleClasses: Record<ChatMessage["role"], string> = {
  user: "self-end border-cyan-800 bg-cyan-950 text-cyan-50",
  assistant: "self-start border-zinc-800 bg-zinc-900",
  system: "self-center border-amber-800 bg-amber-950 text-amber-200"
};

const summarizable: ReadonlySet<Task["status"]> = new Set(["ready_to_merge", "done", "failed", "needs_approval"]);

export function LeadChatPanel(props: LeadChatPanelProps) {
  const { session, messages, streamingText, draft } = props;
  const feedRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const running = session.status === "running";
  const canSend = !running && Boolean(draft.trim());

  useEffect(() => {
    const el = feedRef.current;
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, streamingText, props.tasks]);

  async function send() {
    if (!canSend) return;
    const content = draft.trim();
    props.onDraftChange(() => "");
    stickToBottomRef.current = true;
    if (!(await props.onSend(content))) props.onDraftChange((current) => current || content);
  }

  return (
    <>
      <header className="flex flex-wrap items-center gap-2 text-xs">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium text-zinc-200" title={session.title}>{session.title}</h2>
        <span className="rounded border border-zinc-700 px-1.5 py-0.5 font-mono text-zinc-300">
          {[session.membershipId ?? "auto", session.model ?? "default", session.effort].filter(Boolean).join(" · ")}
        </span>
        <select aria-label="Lead membership" disabled={running} value={session.membershipId ?? ""}
          onChange={(e) => props.onUpdateSession({ membershipId: e.target.value })}
          className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 disabled:opacity-40">
          {!session.membershipId && <option value="" disabled>auto</option>}
          {props.providers.map((p) => <option key={p.membershipId} value={p.membershipId}>{p.membershipId}</option>)}
        </select>
        <button aria-pressed={session.autoWake} onClick={() => props.onUpdateSession({ autoWake: !session.autoWake })}
          className={`rounded border px-2 py-1 ${session.autoWake ? "border-cyan-700 bg-cyan-950 text-cyan-100" : "border-zinc-700 text-zinc-400 hover:bg-zinc-800"}`}>
          Auto-Wake
        </button>
        {running && (
          <button onClick={props.onStop} className="rounded bg-rose-700 px-2 py-1 font-medium hover:bg-rose-600">Stop</button>
        )}
      </header>
      <div
        ref={feedRef}
        role="log"
        aria-label="Chat messages"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto rounded border border-zinc-800 p-3"
      >
        {messages.length === 0 && !streamingText && <p className="text-xs text-zinc-400">No messages yet.</p>}
        {messages.map((message) => (
          <div key={message.id} className="flex flex-col gap-1">
            <div className={`max-w-[90%] whitespace-pre-wrap break-words rounded border px-3 py-2 ${bubbleClasses[message.role]}`}>
              {message.content}
            </div>
            {message.linkedTaskIds.map((taskId) => {
              const task = props.tasks.find((entry) => entry.id === taskId);
              if (!task) return null;
              return (
                <div key={task.id} className={`flex items-center gap-2 rounded border p-2 text-xs ${task.id === props.selectedTaskId ? "border-cyan-700 bg-zinc-800" : "border-zinc-800"}`}>
                  <button onClick={() => props.onSelectTask(task.id)} title={task.prompt}
                    aria-pressed={task.id === props.selectedTaskId}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
                    <StatusDot tone={taskStatusLabel(task.status).tone} label={taskStatusLabel(task.status).label} />
                    <span className="shrink-0 text-zinc-400">{taskStatusLabel(task.status).label}</span>
                    <span className="truncate text-zinc-200">{task.prompt}</span>
                  </button>
                  {summarizable.has(task.status) && (
                    <button disabled={running} onClick={() => props.onSummarizeTask(task.id)}
                      className="shrink-0 rounded border border-cyan-700 bg-cyan-950 px-2 py-1 text-cyan-100 hover:bg-cyan-900 disabled:opacity-40">
                      Summarize in chat
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ))}
        {streamingText && (
          <div aria-busy="true" className={`max-w-[90%] whitespace-pre-wrap break-words rounded border px-3 py-2 ${bubbleClasses.assistant}`}>
            {streamingText}
          </div>
        )}
      </div>
      <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <textarea
          aria-label="Chat message"
          className="min-h-16 min-w-0 flex-1 resize-y rounded border border-zinc-700 bg-zinc-900 px-3 py-2"
          placeholder="Message the lead..."
          value={draft}
          maxLength={8000}
          onChange={(e) => { const value = e.target.value; props.onDraftChange(() => value); }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button type="submit" disabled={!canSend}
          className="rounded bg-emerald-600 px-3 py-2 font-medium text-white hover:bg-emerald-500 disabled:opacity-40">
          Send
        </button>
      </form>
    </>
  );
}
