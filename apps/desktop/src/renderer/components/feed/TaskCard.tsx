import { useRef, useState } from "react";
import type { Task, TaskDiffSummary } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { HoldToDiscardButton } from "@/components/ui/HoldToDiscardButton";
import { StatusDot } from "@/components/shell/StatusDot";
import { deniedText, failureText, githubLeftovers, permissionModeLabel, ranWithText, taskStatusLabel } from "@/lib/copy";
import { viewOnGithub } from "@/lib/github";
import { cn } from "@/lib/utils";
import { InlineChangesCard } from "./InlineChangesCard";

const summarizable: ReadonlySet<Task["status"]> = new Set(["ready_to_merge", "done", "failed", "needs_approval"]);

const discardableStatus: ReadonlySet<Task["status"]> = new Set(["failed", "needs_approval", "ready_to_merge", "done"]);

/** Deletes what the task changed, after a confirmation. Renders nothing while there is nothing to delete. */
export function DiscardTaskButton({ task, onDiscard }: { task: Task; onDiscard: () => void }) {
  const [open, setOpen] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  if (!task.worktreePath || task.mergeQueuedAt || !discardableStatus.has(task.status)) return null;
  const merged = task.status === "done";
  const label = merged ? "Clean up work folder" : "Delete task changes";
  return (<>
    <Button type="button" size="xs" variant="ghost" onClick={() => setOpen(true)}>{label}</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent showCloseButton={false} onOpenAutoFocus={(event) => { event.preventDefault(); cancelRef.current?.focus(); }}>
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>
            {merged ? "The work folder will be deleted, including any files that were not merged. This cannot be undone."
              : "The files this task changed will be deleted. This cannot be undone. Anything you added or edited in its work folder is deleted too."}
            {githubLeftovers(task)}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="sm:items-center">
          <Button
            type="button"
            size="xs"
            variant="link"
            className="mr-auto text-muted-foreground hover:text-destructive"
            onClick={() => { setOpen(false); onDiscard(); }}
          >
            {label}
          </Button>
          <DialogClose asChild><Button ref={cancelRef} type="button" variant="outline">Cancel</Button></DialogClose>
          <HoldToDiscardButton
            label={merged ? "Hold to clean up" : "Hold to discard"}
            title={merged ? "Hold to delete the separate work folder" : "Hold to permanently delete all files in this task's work folder"}
            onDiscard={() => { setOpen(false); onDiscard(); }}
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>);
}

/** A task the lead started, as it appears under the message that started it. */
export function TaskCard({ task, warning, selected, busy, awaitingModel, diffSummary, onOpen, onViewChanges, onSummarize, onDiscard }: {
  task: Task;
  warning: string | null;
  selected: boolean;
  /** The chat is writing or waiting for a model, so it cannot be asked for a summary. */
  busy: boolean;
  awaitingModel?: boolean;
  diffSummary?: TaskDiffSummary | null;
  onOpen: () => void;
  onViewChanges: () => void;
  onSummarize: () => void;
  onDiscard: () => void;
}) {
  const status = taskStatusLabel(task.status, awaitingModel);
  const failure = failureText(task);
  const denied = task.denied ? deniedText(task.denied) : null;
  const ranWith = ranWithText(task);
  // It stopped before any agent ran, so there is nothing to look at or sum up.
  const neverRan = task.status === "failed" && task.runCount === 0;
  return (
    <div className="flex flex-col gap-2 text-[13px]">
      <button type="button" onClick={onOpen} title={task.prompt} aria-pressed={selected}
        className="q-press flex min-w-0 items-start gap-2 rounded text-left focus-visible:outline-2 focus-visible:outline-ring">
        <span className={cn("min-w-0 flex-1 truncate font-medium", selected && "underline underline-offset-4")}>{task.prompt}</span>
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot tone={status.tone} label={status.label} />{status.label}
          {task.permissionMode === "full_auto" && (
            <span className="rounded-full border border-attention/40 bg-attention/10 px-2 py-0.5 text-[11px] font-medium text-attention">
              {permissionModeLabel(task.permissionMode)}
            </span>
          )}
        </span>
      </button>
      {failure && <p className={cn("break-words text-xs", task.status === "failed" ? "text-failed" : "text-attention")}>{failure}</p>}
      {ranWith && <p className="truncate text-xs text-muted-foreground">{ranWith}</p>}
      {warning && <p className="text-xs text-attention">{warning}</p>}
      {denied && <p className="truncate text-xs text-attention" title={denied}>{denied}</p>}
      {diffSummary && <InlineChangesCard summary={diffSummary} onViewChanges={onViewChanges} />}
      <div className="flex flex-wrap gap-2">
        {!neverRan && <Button type="button" size="xs" variant="outline" onClick={onViewChanges}>View changes</Button>}
        {task.prUrl && <Button type="button" size="xs" variant="ghost" onClick={() => viewOnGithub(task.prUrl!)}>View pull request</Button>}
        {!awaitingModel && !neverRan && summarizable.has(task.status) && (
          <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={onSummarize}>Summarize in chat</Button>
        )}
        <DiscardTaskButton task={task} onDiscard={onDiscard} />
      </div>
    </div>
  );
}
