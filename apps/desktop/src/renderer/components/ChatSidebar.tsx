import type { ReactNode } from "react";
import type { ChatSession, Task } from "@acp/shared";
import { taskBadges } from "../lib/spec";

export type SidebarMode = "chats" | "direct" | "specs";

export const taskStatusColor: Record<Task["status"], string> = {
  queued: "bg-zinc-500",
  running: "bg-cyan-500",
  needs_approval: "bg-amber-500",
  verifying: "bg-violet-500",
  ready_to_merge: "bg-blue-500",
  done: "bg-emerald-500",
  failed: "bg-rose-500"
};

interface ChatSidebarProps {
  mode: SidebarMode;
  onModeChange: (mode: SidebarMode) => void;
  canCreate: boolean;
  chats: ChatSession[];
  selectedChatId: string | null;
  tasks: Task[];
  selectedTaskId: string | null;
  onNewChat: () => void;
  onSelectChat: (id: string) => void;
  onSelectTask: (id: string) => void;
  /** Shown in Direct Run and Specs mode. */
  children: ReactNode;
}

const modes: [SidebarMode, string][] = [["chats", "Lead Chats"], ["direct", "Direct Run"], ["specs", "Specs"]];

export function ChatSidebar(props: ChatSidebarProps) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex gap-1 border-b border-r border-zinc-800 p-2" aria-label="Sidebar mode">
        {modes.map(([mode, label]) => (
          <button key={mode} aria-pressed={props.mode === mode} onClick={() => props.onModeChange(mode)}
            className={`flex-1 rounded border px-2 py-1 text-xs ${props.mode === mode ? "border-cyan-700 bg-cyan-950 text-cyan-100" : "border-zinc-700 text-zinc-400 hover:bg-zinc-800"}`}>
            {label}
          </button>
        ))}
      </div>
      {props.mode !== "chats" ? (
        <div className="flex min-h-0 flex-1 flex-col [&>aside]:flex-1">{props.children}</div>
      ) : (
        <nav className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto border-r border-zinc-800 p-2" aria-label="Lead chats">
          <button disabled={!props.canCreate} onClick={props.onNewChat}
            className="shrink-0 rounded border border-zinc-700 px-2 py-1.5 text-xs hover:bg-zinc-800 disabled:opacity-40">
            + New Chat
          </button>
          {props.chats.length === 0 && <p className="px-2 text-sm text-zinc-400">No chats yet.</p>}
          {props.chats.map((chat) => {
            const active = chat.id === props.selectedChatId;
            const linked = active ? props.tasks.filter((task) => task.chatSessionId === chat.id) : [];
            return (
              <div key={chat.id}>
                <button onClick={() => props.onSelectChat(chat.id)} aria-pressed={active} title={chat.title}
                  className={`w-full rounded-md border p-2 text-left ${active ? "border-cyan-700 bg-zinc-800" : "border-transparent hover:bg-zinc-900"}`}>
                  <div className="flex items-center gap-1.5">
                    {chat.status !== "idle" && (
                      <span role="img" aria-label={chat.status}
                        className={`size-1.5 shrink-0 rounded-full ${chat.status === "running" ? "animate-pulse bg-cyan-500" : "bg-rose-500"}`} />
                    )}
                    <span className="truncate text-sm text-zinc-200">{chat.title}</span>
                  </div>
                  <p className="truncate font-mono text-[10px] text-zinc-400">{chat.membershipId ?? "auto"}</p>
                </button>
                {linked.map((task) => (
                  <button key={task.id} onClick={() => props.onSelectTask(task.id)} title={task.prompt}
                    aria-pressed={task.id === props.selectedTaskId}
                    className={`ml-3 mt-1 flex w-[calc(100%-0.75rem)] items-center gap-1.5 rounded border px-2 py-1 text-left text-xs ${task.id === props.selectedTaskId ? "border-cyan-700 bg-zinc-800" : "border-transparent hover:bg-zinc-900"}`}>
                    <span role="img" aria-label={task.status.replaceAll("_", " ")}
                      className={`size-1.5 shrink-0 rounded-full ${taskStatusColor[task.status]}`} />
                    <span className="truncate text-zinc-300">{task.prompt}</span>
                    {taskBadges(task, props.tasks).map((badge, index) => (
                      <span key={index} className="max-w-[50%] shrink-0 truncate text-[10px] text-violet-300">{badge}</span>
                    ))}
                  </button>
                ))}
              </div>
            );
          })}
        </nav>
      )}
    </div>
  );
}
