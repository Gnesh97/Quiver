import { modelName } from "@/lib/model-picker";
import type { ComponentProps } from "react";
import type { InboxItem, TaskRun } from "@acp/shared";
import { CheckpointTimeline } from "./CheckpointTimeline";

const DECISION: Record<InboxItem["status"], string> = { pending: "Waiting", approved: "Approved", rejected: "Rejected", dismissed: "Dismissed" };

interface HistoryTabProps {
  runs: TaskRun[];
  inboxItems: InboxItem[];
  accountLabels?: Readonly<Record<string, string>>;
  restore: ComponentProps<typeof CheckpointTimeline>;
}

export function HistoryTab({ runs, inboxItems, restore, accountLabels = {} }: HistoryTabProps) {
  const resolved = inboxItems.filter((item) => item.status !== "pending");
  if (runs.length === 0) return <p className="p-3 text-xs text-muted-foreground">Each attempt on this task will be listed here.</p>;
  return (
    <div className="flex min-h-0 flex-col gap-3 overflow-auto text-xs">
      <ol className="flex flex-col gap-2">
        {runs.map((run, index) => {
          const from = runs.findIndex((entry) => entry.id === run.handoffFromRunId);
          const account = run.membershipId ? accountLabels[run.membershipId] ?? run.membershipId : run.provider;
          return (
            <li key={run.id} className="rounded-md border bg-card p-2">
              <p className="font-medium">Run <span className="tabular-nums">{index + 1}</span></p>
              <p className="break-words text-muted-foreground">
                {[account, run.model ? modelName(run.model) : "default model", run.effort].filter(Boolean).join(" · ")}
              </p>
              {from >= 0 && <p className="text-muted-foreground">Continued from run {from + 1}</p>}
            </li>
          );
        })}
      </ol>
      <CheckpointTimeline {...restore} />
      {resolved.length > 0 && (
        <section className="flex flex-col gap-2">
          <h3 className="font-medium text-subtle-foreground">Your decisions</h3>
          {resolved.map((item) => (
            <div key={item.id} className="rounded-md border p-2">
              <p>{DECISION[item.status]}: {item.title}</p>
              <p className="whitespace-pre-wrap break-words text-muted-foreground">{item.detail}</p>
              {item.resolutionNote && <p className="break-words text-muted-foreground">{item.resolutionNote}</p>}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
