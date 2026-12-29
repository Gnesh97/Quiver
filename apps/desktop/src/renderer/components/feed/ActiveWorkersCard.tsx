import { useState, type ReactNode } from "react";
import { AnimatePresence, m, useReducedMotionConfig } from "motion/react";
import { Check, ChevronDown, Loader2 } from "lucide-react";
import type { TaskDiffSummary } from "@acp/shared";
import type { ActiveWorkersSummary, WorkerDisplayState } from "@/lib/active-workers";
import { resolveTransition, TRANSITION_SURFACE } from "@/lib/motion";
import { cn } from "@/lib/utils";

export interface ActiveWorkersCardProps {
  summary: ActiveWorkersSummary;
  diffSummaries?: Readonly<Record<string, TaskDiffSummary>>;
  onOpenTask: (taskId: string) => void;
  companion?: ReactNode;
  className?: string;
}

const workerStatusLabels = {
  needs_approval: "Needs approval",
  working: "Working",
  failed: "Failed",
  queued: "Queued",
  done: "Done"
} satisfies Record<WorkerDisplayState, string>;

const dotColors = {
  needs_approval: "bg-attention",
  failed: "bg-failed",
  queued: "bg-muted-foreground/50"
};

function WorkerStatusGlyph({ state }: { state: WorkerDisplayState }) {
  if (state === "working") {
    return <Loader2 aria-hidden="true" className="size-3.5 shrink-0 q-spin-fast text-working" />;
  }
  if (state === "done") {
    return <Check aria-hidden="true" className="size-3.5 shrink-0 text-ready" />;
  }
  return (
    <span aria-hidden="true" className="flex size-3.5 shrink-0 items-center justify-center">
      <span className={cn("size-1.5 rounded-full", dotColors[state])} />
    </span>
  );
}

export function ActiveWorkersCard({ summary, diffSummaries, onOpenTask, companion, className }: ActiveWorkersCardProps) {
  const [expanded, setExpanded] = useState(false);
  const reduced = useReducedMotionConfig();

  const topWorker = summary.items[0];
  if (!topWorker) return null;

  return (
    <div className={cn(
      "w-full min-w-0 max-w-full rounded-xl border border-white/[0.10] bg-(--bg-glass) backdrop-blur-md surface-highlight shadow-[0_8px_24px_rgba(0,0,0,0.35)] sm:max-w-xs",
      className
    )}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full min-w-0 items-center gap-2 rounded-xl px-2.5 py-2 text-left active:scale-[0.97] transition-[background-color,color,transform] duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-none! active:transform-[scale(0.97)] focus-visible:outline-2 focus-visible:outline-ring"
      >
        <WorkerStatusGlyph state={topWorker.state} />
        {companion}
        <span className="min-w-0 flex-1 truncate text-xs font-medium tabular-nums" title={summary.headline}>
          {summary.headline}
        </span>
        <ChevronDown aria-hidden="true" className={cn(
          "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
          expanded && "rotate-180"
        )} />
      </button>

      <AnimatePresence initial={false}>
        {expanded && (
          <m.div
            key="workers-list"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={resolveTransition(TRANSITION_SURFACE, Boolean(reduced))}
            className="q-scroll max-h-56 overflow-y-auto border-t border-white/[0.08] p-1"
          >
            {summary.items.map((item) => {
              const diff = diffSummaries?.[item.task.id];
              return (
                <button
                  key={item.task.id}
                  type="button"
                  onClick={() => onOpenTask(item.task.id)}
                  className="flex w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-1.5 py-1 text-left hover:bg-accent/70 active:scale-[0.97] transition-[background-color,color,transform] duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-none! active:transform-[scale(0.97)] focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <span className="shrink-0 rounded border border-white/[0.10] bg-white/[0.04] px-1 font-mono text-[10px] leading-4 text-muted-foreground" title={item.providerLabel ?? undefined}>
                    {item.providerShort}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs" title={item.task.prompt}>{item.task.prompt}</span>
                  {diff?.available && (diff.totalAdded > 0 || diff.totalRemoved > 0) && (
                    <span className="shrink-0 font-mono text-[11px] tabular-nums"><span className="text-ready">+{diff.totalAdded}</span> <span className="text-failed">-{diff.totalRemoved}</span></span>
                  )}
                  <span className="sr-only">{workerStatusLabels[item.state]}</span>
                  <WorkerStatusGlyph state={item.state} />
                </button>
              );
            })}
          </m.div>
        )}
      </AnimatePresence>
    </div>
  );
}
