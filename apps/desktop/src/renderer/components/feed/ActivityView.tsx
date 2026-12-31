import { useEffect, useRef, useState } from "react";
import { ArrowRightLeft, ChevronRight, CircleAlert, CornerDownRight, FilePen, FileText, SquareTerminal, Wrench, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SkeletonLines } from "@/components/ui/skeleton";
import { groupRows, type ActivityKind, type ActivityRow } from "@/lib/activity";
import { cn } from "@/lib/utils";
import { Markdown } from "./Markdown";

const PAGE = 500;

const ICONS: Record<Exclude<ActivityKind, "message">, LucideIcon> = {
  edit: FilePen, command: SquareTerminal, read: FileText, tool: Wrench, handoff: ArrowRightLeft, guide: CornerDownRight, error: CircleAlert, other: ChevronRight
};

function Row({ row }: { row: ActivityRow }) {
  if (row.kind === "message") return <div className="py-1.5"><Markdown text={row.text} /></div>;
  const Icon = ICONS[row.kind];
  const failed = row.ok === false;
  const line = (
    <span className={cn("flex items-center gap-2 text-[13px] text-muted-foreground", failed && "text-failed", row.kind === "handoff" && "text-attention")}>
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className={cn("min-w-0", row.kind === "handoff" ? "[overflow-wrap:anywhere]" : "truncate")} title={row.text}>{row.text}</span>
      {failed && <span className="shrink-0 text-xs">Failed</span>}
    </span>
  );
  if (!row.detail) return <div className="py-1">{line}</div>;
  return (
    <details className="q-disclosure group py-1">
      <summary className="cursor-pointer list-none rounded focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">{line}</summary>
      <pre className="mt-1 ml-5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-card p-2 font-mono text-xs leading-5 text-muted-foreground">{row.detail}</pre>
    </details>
  );
}

/** What the agent did, with consecutive steps folded together. */
export function ActivityView({ rows, raw, running, loading }: { rows: ActivityRow[]; raw: string; running: boolean; loading: boolean }) {
  const [showRaw, setShowRaw] = useState(false);
  const [shown, setShown] = useState(PAGE);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const items = showRaw ? [] : groupRows(rows, running);

  useEffect(() => {
    const el = feedRef.current;
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [rows, raw, showRaw, running]);

  return (
    <section aria-label="Activity log" className="flex min-h-0 flex-1 flex-col gap-1 border-t pt-2">
      <div className="flex items-center justify-between px-1">
        <h2 className="text-xs font-medium text-subtle-foreground">Activity</h2>
        <Button type="button" size="xs" variant="ghost" aria-pressed={showRaw} onClick={() => setShowRaw((prev) => !prev)}>
          {showRaw ? "Show steps" : "Raw log"}
        </Button>
      </div>
      <div
        ref={feedRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="min-h-0 flex-1 overflow-auto px-1"
      >
        {showRaw ? (
          <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-5 text-muted-foreground">{raw}</pre>
        ) : (<>
          {items.length > shown && <Button type="button" size="xs" variant="outline" onClick={() => setShown(shown + PAGE)}>Show earlier</Button>}
          {items.slice(-shown).map((item) => item.kind === "group" ? (
            <details key={item.id} className="q-disclosure py-1">
              <summary className="cursor-pointer rounded text-[13px] text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring">{item.label}</summary>
              <div className="ml-5">
                {item.rows.map((row) => <Row key={row.id} row={row} />)}
              </div>
            </details>
          ) : <Row key={item.id} row={item} />)}
          {rows.length === 0 && (loading
            ? <SkeletonLines label="Loading the activity" className="py-2" />
            : <p className="text-[13px] text-muted-foreground">{running ? "Starting up..." : "Nothing to show for this task."}</p>)}
          {running && rows.length > 0 && <p className="q-working-pulse py-1 text-xs text-muted-foreground">Working...</p>}
        </>)}
      </div>
    </section>
  );
}
