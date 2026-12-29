import { FileDiff } from "lucide-react";
import type { TaskDiffSummary } from "@acp/shared";
import { cn } from "@/lib/utils";

export interface InlineChangesCardProps {
  summary: TaskDiffSummary;
  onViewChanges: () => void;
  className?: string;
}

export function InlineChangesCard({ summary, onViewChanges, className }: InlineChangesCardProps) {
  if (!summary.available) {
    if (!summary.diffLineCount || summary.diffLineCount <= 0) return null;

    return (
      <button
        type="button"
        onClick={onViewChanges}
        className={cn("rounded px-2 py-1 text-xs tabular-nums text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring", className)}
      >
        Changes · {summary.diffLineCount} changed lines
      </button>
    );
  }

  if (summary.fileCount === 0 && summary.totalAdded === 0 && summary.totalRemoved === 0) return null;

  const moreFiles = summary.files.length - 4;
  return (
    <button
      type="button"
      onClick={onViewChanges}
      className={cn(
        "flex w-full flex-col gap-1 rounded-lg border border-white/[0.08] bg-white/[0.02] px-2.5 py-2 text-left",
        "transition-colors duration-120 ease-out hover:border-white/[0.14] hover:bg-white/[0.04] active:scale-[0.98]",
        "focus-visible:outline-2 focus-visible:outline-ring surface-highlight",
        className
      )}
    >
      <span className="flex items-center gap-2 text-xs font-medium">
        <FileDiff aria-hidden="true" className="size-4 shrink-0" />
        Changes · {summary.fileCount} {summary.fileCount === 1 ? "file" : "files"}
        <span className="ml-auto text-ready tabular-nums">+{summary.totalAdded}</span>
        <span className="text-failed tabular-nums">-{summary.totalRemoved}</span>
      </span>
      {summary.files.slice(0, 4).map((file) => (
        <span key={file.path} className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{file.path}</span>
          <span className="text-ready tabular-nums text-[11px]">+{file.added}</span>
          <span className="text-failed tabular-nums text-[11px]">-{file.removed}</span>
        </span>
      ))}
      {moreFiles > 0 && (
        <span className="text-xs text-muted-foreground">+{moreFiles} more {moreFiles === 1 ? "file" : "files"}</span>
      )}
    </button>
  );
}
