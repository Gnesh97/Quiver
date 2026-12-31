import { useState, type ReactNode } from "react";
import { Check, ChevronDown, Loader2 } from "lucide-react";
import type { TaskDiffSummary } from "@acp/shared";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { BlurSwap } from "@/components/ui/BlurSwap";
import { failureText } from "@/lib/copy";
import type { ActiveWorkersSummary, WorkerDisplayState } from "@/lib/active-workers";
import { cn } from "@/lib/utils";

export interface ActiveWorkersCardProps {
  summary: ActiveWorkersSummary;
  diffSummaries?: Readonly<Record<string, TaskDiffSummary>>;
  onOpenTask: (taskId: string) => void;
  onOpenChange?: (open: boolean) => void;
  companion?: ReactNode;
  companionStatus?: string;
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
    return <Loader2 aria-hidden="true" strokeWidth={1.5} className="size-3.5 shrink-0 q-spin-fast text-working" />;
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

export function ActiveWorkersCardBody({
  summary, diffSummaries, onOpenTask, companion, companionStatus = "Idle",
}: Omit<ActiveWorkersCardProps, "className">) {
  return (
    <>
      {companion && (
        <div className="q-blur-swap flex items-center gap-2 px-2">
          {companion}
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-medium">Igor</h3>
            <p className="truncate text-xs text-muted-foreground">Lead orchestrator</p>
          </div>
          <span aria-live="polite" className="shrink-0 text-xs text-muted-foreground">{companionStatus}</span>
        </div>
      )}
      {summary.items.length > 0 && (
        <div className={cn("q-scroll max-h-56 overflow-y-auto p-1", companion && "border-t border-white/[0.08]")}>
          {summary.items.map((item) => {
            const diff = diffSummaries?.[item.task.id];
            const taskName = item.task.prompt.split(/\r\n?|\n/, 1)[0]?.trim();
            const failure = failureText(item.task);
            return (
              <button
                key={item.task.id}
                type="button"
                onClick={() => onOpenTask(item.task.id)}
                className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent/70 focus-visible:outline-2 focus-visible:outline-ring"
              >
                <span className="shrink-0 rounded border border-white/[0.10] bg-white/[0.04] px-1 font-mono text-[10px] leading-4 text-muted-foreground" title={item.providerLabel ?? undefined}>
                  {item.providerShort}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs" title={taskName}>{taskName}</span>
                  {failure && <span className="block truncate text-[11px] text-muted-foreground" title={failure}>{failure}</span>}
                </span>
                {diff?.available && (diff.totalAdded > 0 || diff.totalRemoved > 0) && (
                  <span className="shrink-0 font-mono text-[11px] tabular-nums"><span className="text-ready">+{diff.totalAdded}</span> <span className="text-failed">-{diff.totalRemoved}</span></span>
                )}
                <span className={item.statusLabel ? "shrink-0 text-xs text-muted-foreground" : "sr-only"}>
                  {item.statusLabel ?? workerStatusLabels[item.state]}
                </span>
                <WorkerStatusGlyph state={item.state} />
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

export function ActiveWorkersCard({ className, ...props }: ActiveWorkersCardProps) {
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const { summary, companion, companionStatus = "Idle", onOpenTask } = props;
  function changeOpen(next: boolean) {
    setOpen(next);
    props.onOpenChange?.(next);
  }

  const hasWorkers = summary.items.length > 0;
  if (!hasWorkers && !companion) return null;

  const headline = hasWorkers ? summary.headline : `Igor · ${companionStatus}`;
  const dot = summary.counts.failed > 0 ? "bg-failed"
    : summary.counts.waiting > 0 ? "bg-attention"
    : hasWorkers ? "bg-ready" : "bg-ready/40";
  return (
    <div className={cn("relative min-w-0", className)}>
      <Popover open={open} onOpenChange={changeOpen}>
        <PopoverTrigger className="flex h-7 max-w-[min(15rem,42vw,100%)] items-center gap-2 rounded-full border border-white/[0.08] bg-surface px-2.5 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
          <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", dot)} />
          <BlurSwap valueKey={headline} className="min-w-0">
            <span className="truncate text-xs font-medium tabular-nums" title={headline}>{headline}</span>
          </BlurSwap>
          <ChevronDown aria-hidden="true" className={cn("q-chevron size-3.5 shrink-0 text-muted-foreground", open && "rotate-180")} />
        </PopoverTrigger>
        {/* One-shot clips advance Igor's state even when the team card is closed. */}
        {!content && companion && <span hidden>{companion}</span>}
        <PopoverContent ref={setContent} side="bottom" align="end" sideOffset={10} className="z-30 w-[296px] max-w-[calc(100vw-2rem)] bg-surface p-0">
          <ActiveWorkersCardBody {...props} companion={content ? companion : undefined} onOpenTask={(taskId) => {
            changeOpen(false);
            onOpenTask(taskId);
          }} />
        </PopoverContent>
      </Popover>
    </div>
  );
}
