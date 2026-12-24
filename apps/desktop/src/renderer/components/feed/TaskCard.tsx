import type { Task } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/shell/StatusDot";
import { taskStatusLabel } from "@/lib/copy";
import { cn } from "@/lib/utils";

const summarizable: ReadonlySet<Task["status"]> = new Set(["ready_to_merge", "done", "failed", "needs_approval"]);

/** A task the lead started, as it appears under the message that started it. */
export function TaskCard({ task, selected, busy, onOpen, onViewChanges, onSummarize }: {
  task: Task;
  selected: boolean;
  /** The lead is writing, so it cannot be asked for a summary. */
  busy: boolean;
  onOpen: () => void;
  onViewChanges: () => void;
  onSummarize: () => void;
}) {
  const status = taskStatusLabel(task.status);
  return (
    <div className={cn("flex flex-col gap-2 rounded-lg border bg-card p-3 text-[13px]", selected && "border-ring/60")}>
      <button type="button" onClick={onOpen} title={task.prompt} aria-pressed={selected}
        className="flex min-w-0 items-start gap-2 rounded text-left focus-visible:outline-2 focus-visible:outline-ring">
        <span className="min-w-0 flex-1 truncate font-medium">{task.prompt}</span>
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot tone={status.tone} label={status.label} />{status.label}
        </span>
      </button>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="xs" variant="outline" onClick={onViewChanges}>View changes</Button>
        {summarizable.has(task.status) && (
          <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={onSummarize}>Summarize in chat</Button>
        )}
      </div>
    </div>
  );
}
