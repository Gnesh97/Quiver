import type { Task } from "@acp/shared";
import { TASK_PROFILES } from "@acp/shared";
import { taskBadges } from "../lib/spec";

export interface TaskSidebarProps {
  tasks: Task[];
  selectedTaskId: string | null;
  onSelectTask: (id: string) => void;
}

const statusColor: Record<Task["status"], string> = {
  queued: "bg-zinc-500",
  running: "bg-cyan-500",
  needs_approval: "bg-amber-500",
  verifying: "bg-violet-500",
  ready_to_merge: "bg-blue-500",
  done: "bg-emerald-500",
  failed: "bg-rose-500"
};

export function TaskSidebar({ tasks, selectedTaskId, onSelectTask }: TaskSidebarProps) {
  return (
    <aside className="flex min-h-0 min-w-0 flex-col overflow-y-auto border-r border-zinc-800 p-2" aria-label="Tasks">
      <h2 className="mb-2 px-2 text-xs font-semibold text-zinc-400">Tasks</h2>
      {tasks.length === 0 && <p className="px-2 text-sm text-zinc-400">No tasks yet.</p>}
      {tasks.map((task) => (
        <button
          key={task.id}
          onClick={() => onSelectTask(task.id)}
          aria-pressed={task.id === selectedTaskId}
          title={task.prompt}
          className={`mb-1 rounded-md border p-2 text-left ${task.id === selectedTaskId ? "border-cyan-700 bg-zinc-800" : "border-transparent hover:bg-zinc-900"}`}
        >
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className={`size-1.5 rounded-full ${statusColor[task.status]}`} />
            <span className="text-zinc-400">{task.status.replaceAll("_", " ")}</span>
            <span className="ml-auto rounded bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-400">
              {TASK_PROFILES[task.profile].label}
            </span>
          </div>
          <p className="mt-1 truncate text-sm text-zinc-200">{task.prompt}</p>
          {taskBadges(task, tasks).map((badge, index) => (
            <span key={index} className="mt-1 block truncate text-[10px] text-violet-300">{badge}</span>
          ))}
          {(task.runCount > 1 || task.handoffCount > 0) && (
            <div className="mt-1 flex gap-1 text-[10px]">
              {task.runCount > 1 && <span className="rounded bg-cyan-950 px-1.5 py-0.5 text-cyan-300">{task.runCount} runs</span>}
              {task.handoffCount > 0 && <span className="rounded bg-amber-950 px-1.5 py-0.5 text-amber-300">handoff {task.handoffCount}</span>}
            </div>
          )}
        </button>
      ))}
    </aside>
  );
}
