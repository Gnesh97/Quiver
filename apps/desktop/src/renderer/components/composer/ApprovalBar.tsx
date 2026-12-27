import { useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { InboxItem, Task, Workspace } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { approvalView, pendingApprovals, shownIndex } from "@/lib/approvals";

export function ApprovalBar({ items, tasks, workspaces, resolvingId, blocked, onResolve, onInspect }: {
  items: InboxItem[];
  tasks: Task[];
  workspaces: Workspace[];
  resolvingId: string | null;
  blocked?: boolean;
  onResolve: (id: string, decision: "approved" | "rejected") => Promise<void>;
  onInspect: (item: InboxItem) => void;
}) {
  const pending = pendingApprovals(items);
  const [shown, setShown] = useState<{ id: string; index: number } | null>(null);
  // Rejecting cannot be undone, so it takes a second click on the same request.
  const [rejecting, setRejecting] = useState<string | null>(null);
  const at = shownIndex(pending, shown);
  const item = pending[at];
  if (blocked || !item) return null;
  if (shown?.id !== item.id || shown.index !== at) setShown({ id: item.id, index: at });
  const page = (to: number) => {
    setRejecting(null);
    setShown({ id: pending[to]!.id, index: to });
  };
  const view = approvalView(item);
  const task = tasks.find((entry) => entry.id === item.taskId);
  const project = workspaces.find((entry) => entry.id === task?.workspaceId)?.name;

  return (
    <section aria-label="Waiting for your approval" className="shrink-0 rounded-xl border border-attention/40 bg-card p-3">
      <div className="flex items-baseline gap-2">
        <h2 className="min-w-0 flex-1 text-sm font-semibold text-attention">{view.title}</h2>
        {pending.length > 1 && (
          <div className="flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
            <Button variant="ghost" size="icon-xs" aria-label="Previous request" disabled={at === 0} onClick={() => page(at - 1)}><ChevronLeft /></Button>
            {at + 1} of {pending.length}
            <Button variant="ghost" size="icon-xs" aria-label="Next request" disabled={at === pending.length - 1} onClick={() => page(at + 1)}><ChevronRight /></Button>
          </div>
        )}
      </div>
      <p className="truncate text-[13px]" title={task?.prompt}>
        {project && <strong className="font-semibold">{project}: </strong>}{task?.prompt ?? item.title}
      </p>
      <p className="mt-2 max-h-24 overflow-auto whitespace-pre-wrap break-words text-[13px]">{item.detail}</p>
      {/* Keyed by request: the next one gets new buttons, so focus never carries over to them. */}
      <div key={item.id} className="mt-3 flex flex-wrap items-center gap-2"
        // A held Enter and the second click of a double click are not a decision.
        onKeyDownCapture={(event) => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
        onMouseDownCapture={(event) => { if (event.detail > 1) event.preventDefault(); }}
        onClickCapture={(event) => { if (event.detail > 1) event.stopPropagation(); }}>
        <Button size="sm" disabled={resolvingId !== null} onClick={() => void onResolve(item.id, "approved")}>
          {resolvingId === item.id ? "Working..." : view.approve}
        </Button>
        <Button size="sm" variant="destructive" disabled={resolvingId !== null}
          onClick={() => {
            if (rejecting !== item.id) return setRejecting(item.id);
            setRejecting(null);
            void onResolve(item.id, "rejected");
          }}>
          {rejecting === item.id ? "Click again to reject" : view.reject}
        </Button>
        {rejecting === item.id && <Button size="sm" variant="outline" onClick={() => setRejecting(null)}>Cancel</Button>}
        <Button size="sm" variant="ghost" onClick={() => onInspect(item)}>Inspect</Button>
        <p className="w-full text-xs text-subtle-foreground">{view.consequence}</p>
      </div>
    </section>
  );
}
