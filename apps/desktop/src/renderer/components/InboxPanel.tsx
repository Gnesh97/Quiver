import type { InboxItem } from "@acp/shared";

interface InboxPanelProps {
  items: InboxItem[];
  resolvingId: string | null;
  onResolve: (id: string, decision: "approved" | "rejected") => Promise<void>;
  onSelectTask: (taskId: string) => void;
}

const kindClasses: Record<InboxItem["kind"], string> = {
  permission: "border-amber-700 bg-amber-950 text-amber-200",
  doom_loop: "border-rose-700 bg-rose-950 text-rose-200",
  verification_failed: "border-orange-700 bg-orange-950 text-orange-200",
  merge_conflict: "border-violet-700 bg-violet-950 text-violet-200"
};

export function InboxPanel({ items, resolvingId, onResolve, onSelectTask }: InboxPanelProps) {
  const pending = items.filter((item) => item.status === "pending");
  const resolved = items.filter((item) => item.status !== "pending")
    .sort((a, b) => (b.resolvedAt ?? b.createdAt).localeCompare(a.resolvedAt ?? a.createdAt)).slice(0, 5);

  return (
    <section aria-label="Inbox" className="max-h-[45%] shrink-0 overflow-auto border-b border-r border-zinc-800 p-2">
      <h2 className="mb-2 flex items-center justify-between px-2 text-xs font-semibold text-zinc-400">
        Inbox <span className="rounded bg-amber-950 px-1.5 py-0.5 text-amber-200">{pending.length} pending</span>
      </h2>
      <div className="space-y-2">
        {pending.map((item) => (
          <article key={item.id} className="rounded border border-zinc-700 bg-zinc-900 p-2 text-xs">
            <span className={`inline-block rounded border px-1.5 py-0.5 ${kindClasses[item.kind]}`}>
              {item.kind.replaceAll("_", " ")}
            </span>
            <button type="button" onClick={() => onSelectTask(item.taskId)} title="Open task"
              className="mt-2 block break-words text-left font-medium text-zinc-100 hover:text-cyan-200">
              {item.title}
            </button>
            <p className="mt-1 whitespace-pre-wrap break-words text-zinc-400">{item.detail}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" disabled={resolvingId !== null} onClick={() => void onResolve(item.id, "approved")}
                className="rounded bg-emerald-700 px-2 py-1 font-medium text-white hover:bg-emerald-600 disabled:opacity-40">
                {resolvingId === item.id ? "Resolving..." : "Approve"}
              </button>
              <button type="button" disabled={resolvingId !== null} onClick={() => void onResolve(item.id, "rejected")}
                className="rounded border border-rose-700 px-2 py-1 text-rose-200 hover:bg-rose-950 disabled:opacity-40">
                Reject
              </button>
            </div>
          </article>
        ))}
        {resolved.length > 0 && (
          <details className="rounded border border-zinc-800 p-2 text-xs text-zinc-400">
            <summary className="cursor-pointer">Recently resolved ({resolved.length})</summary>
            <ul className="mt-2 space-y-2">
              {resolved.map((item) => (
                <li key={item.id} className="border-t border-zinc-800 pt-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`rounded border px-1.5 py-0.5 ${kindClasses[item.kind]}`}>{item.kind.replaceAll("_", " ")}</span>
                    <span>{item.status}</span>
                  </div>
                  <button type="button" onClick={() => onSelectTask(item.taskId)} title="Open task"
                    className="mt-1 block break-words text-left text-zinc-200 hover:text-cyan-200">{item.title}</button>
                  <p className="mt-1 whitespace-pre-wrap break-words">{item.detail}</p>
                  {item.resolutionNote && <p className="mt-1 break-words">{item.resolutionNote}</p>}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </section>
  );
}
