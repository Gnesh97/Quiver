import { useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { AnimatePresence, m, useIsPresent, useReducedMotionConfig } from "motion/react";
import type { InboxItem, Task, Workspace } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { approvalTextParts } from "@/lib/approval-text";
import { approvalView, pendingApprovals, shownIndex } from "@/lib/approvals";
import { resolveTransition, SURFACE_VARIANTS, TRANSITION_SURFACE } from "@/lib/motion";

function ApprovalCard({
  item, at, total, tasks, workspaces, resolvingId, allowFullAutoUpgrade, rejecting, setRejecting, onPage, onResolve, onInspect
}: {
  item: InboxItem;
  at: number;
  total: number;
  tasks: Task[];
  workspaces: Workspace[];
  resolvingId: string | null;
  allowFullAutoUpgrade: boolean;
  rejecting: string | null;
  setRejecting: (id: string | null) => void;
  onPage: (to: number) => void;
  onResolve: (id: string, decision: "approved" | "rejected", opts?: { switchToFullAuto?: boolean }) => Promise<void>;
  onInspect: (item: InboxItem) => void;
}) {
  const isPresent = useIsPresent();
  const reduced = useReducedMotionConfig();
  const view = approvalView(item);
  const detail = approvalTextParts(item.detail);
  const task = tasks.find((entry) => entry.id === item.taskId);
  const project = workspaces.find((entry) => entry.id === task?.workspaceId)?.name;
  const canSwitchToFullAuto = allowFullAutoUpgrade && item.kind === "permission" && task?.permissionMode !== "full_auto" && item.payload.externalComment !== true;
  const controlsDisabled = !isPresent || resolvingId !== null;

  return (
    <m.section
      aria-label="Waiting for your approval"
      inert={!isPresent}
      initial={SURFACE_VARIANTS.initial}
      animate={SURFACE_VARIANTS.animate}
      exit={SURFACE_VARIANTS.exit}
      transition={resolveTransition(TRANSITION_SURFACE, Boolean(reduced))}
      className="shrink-0 rounded-xl border border-attention/35 bg-surface/95 p-3 surface-highlight backdrop-blur-sm data-[exiting=true]:pointer-events-none"
      data-exiting={isPresent ? undefined : "true"}
    >
      <div className="flex items-baseline gap-2">
        <h2 className="min-w-0 flex-1 text-sm font-semibold text-attention">{view.title}</h2>
        {total > 1 && (
          <div className="flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
            <Button variant="ghost" size="icon-xs" aria-label="Previous request" disabled={!isPresent || at === 0} onClick={() => { if (isPresent) onPage(at - 1); }}><ChevronLeft /></Button>
            {at + 1} of {total}
            <Button variant="ghost" size="icon-xs" aria-label="Next request" disabled={!isPresent || at === total - 1} onClick={() => { if (isPresent) onPage(at + 1); }}><ChevronRight /></Button>
          </div>
        )}
      </div>
      <p className="truncate text-[13px]" title={task?.prompt}>
        {project && <strong className="font-semibold">{project}: </strong>}{task?.prompt ?? item.title}
      </p>
      <code className="mt-2 block max-h-28 overflow-auto whitespace-pre-wrap break-all font-mono text-xs leading-5">
        {detail.parts.map((part, index) => part.named
          ? <span key={index} className="rounded-xs bg-attention/15 text-attention">{part.text}</span>
          : part.text)}
      </code>
      {detail.hiddenLength > 0 && (
        <>
          <p className="mt-1 text-xs text-attention">
            … {detail.hiddenLength.toLocaleString("en-US")} {detail.hiddenLength === 1 ? "character" : "characters"} in the middle hidden. Ends with:
          </p>
          <code className="block max-h-20 overflow-auto whitespace-pre-wrap break-all font-mono text-xs leading-5">
            {detail.tail.map((part, index) => part.named
              ? <span key={index} className="rounded-xs bg-attention/15 text-attention">{part.text}</span>
              : part.text)}
          </code>
        </>
      )}
      {/* Keyed by request: the next one gets new buttons, so focus never carries over to them. */}
      <div key={item.id} className="mt-3 flex flex-wrap items-center gap-2"
        // A held Enter and the second click of a double click are not a decision.
        onKeyDownCapture={(event) => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
        onMouseDownCapture={(event) => { if (event.detail > 1) event.preventDefault(); }}
        onClickCapture={(event) => { if (event.detail > 1) event.stopPropagation(); }}>
        <Button size="sm" disabled={controlsDisabled} onClick={() => { if (isPresent) void onResolve(item.id, "approved"); }}>
          {resolvingId === item.id ? "Working..." : view.approve}
        </Button>
        {canSwitchToFullAuto && (
          <Button type="button" size="sm" variant="outline" className="border-attention/40 text-attention hover:bg-attention/10"
            disabled={controlsDisabled} onClick={() => { if (isPresent) void onResolve(item.id, "approved", { switchToFullAuto: true }); }}>
            Allow &amp; switch to Full auto
          </Button>
        )}
        <Button size="sm" variant="destructive" disabled={controlsDisabled}
          onClick={() => {
            if (!isPresent) return;
            if (rejecting !== item.id) return setRejecting(item.id);
            setRejecting(null);
            void onResolve(item.id, "rejected");
          }}>
          {rejecting === item.id ? "Click again to reject" : view.reject}
        </Button>
        {rejecting === item.id && <Button size="sm" variant="outline" disabled={!isPresent} onClick={() => { if (isPresent) setRejecting(null); }}>Cancel</Button>}
        <Button size="sm" variant="ghost" disabled={!isPresent} onClick={() => { if (isPresent) onInspect(item); }}>Inspect</Button>
        <p className="w-full text-xs text-subtle-foreground">{view.consequence}</p>
      </div>
    </m.section>
  );
}

export function ApprovalBar({ items, tasks, workspaces, resolvingId, blocked, allowFullAutoUpgrade = true, onResolve, onInspect }: {
  items: InboxItem[];
  tasks: Task[];
  workspaces: Workspace[];
  resolvingId: string | null;
  blocked?: boolean;
  allowFullAutoUpgrade?: boolean;
  onResolve: (id: string, decision: "approved" | "rejected", opts?: { switchToFullAuto?: boolean }) => Promise<void>;
  onInspect: (item: InboxItem) => void;
}) {
  const pending = pendingApprovals(items);
  const [shown, setShown] = useState<{ id: string; index: number } | null>(null);
  // Rejecting cannot be undone, so it takes a second click on the same request.
  const [rejecting, setRejecting] = useState<string | null>(null);
  const at = shownIndex(pending, shown);
  const item = pending[at];
  if (!blocked && item && (shown?.id !== item.id || shown.index !== at)) {
    setShown({ id: item.id, index: at });
  }

  return (
    <AnimatePresence initial={false}>
      {blocked || !item ? null : (
        <ApprovalCard
          key="approval-bar"
          item={item}
          at={at}
          total={pending.length}
          tasks={tasks}
          workspaces={workspaces}
          resolvingId={resolvingId}
          allowFullAutoUpgrade={allowFullAutoUpgrade}
          rejecting={rejecting}
          setRejecting={setRejecting}
          onPage={(to) => {
            setRejecting(null);
            setShown({ id: pending[to]!.id, index: to });
          }}
          onResolve={onResolve}
          onInspect={onInspect}
        />
      )}
    </AnimatePresence>
  );
}
