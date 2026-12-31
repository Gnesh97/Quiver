import { useCallback, useEffect, useState } from "react";
import type { ProviderState, RoutingSuggestion } from "@acp/shared";
import { daemonApi, type DaemonConnection } from "@/api";
import { Button } from "@/components/ui/button";
import { accountUsageText, errorText } from "@/lib/copy";
import { formatTokens, tokenTotal } from "@/lib/usage";

type Report = Awaited<ReturnType<typeof daemonApi.getRoutingReport>>;

/** What each account ran, and the routing changes real runs speak for. */
export function UsagePanel({ conn, providers }: { conn: DaemonConnection; providers: ProviderState[] }) {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  const load = useCallback(() => daemonApi.getRoutingReport(conn).then(setReport), [conn]);
  useEffect(() => {
    load().catch((err: Error) => setError(err.message));
  }, [load]);

  async function apply(suggestion: RoutingSuggestion) {
    setApplying(true);
    setError(null);
    try {
      await daemonApi.applyRoutingSuggestion(conn, suggestion);
    } catch (err) {
      setError((err as Error).message);
    }
    // Also after a refusal: the suggestions are then out of date.
    await load().catch((err: Error) => setError(err.message));
    setApplying(false);
  }

  const failure = error ? errorText(error) : null;
  const now = Date.now();
  return (
    <>
      {failure && <p role="alert" className="text-xs text-failed">{failure.title}. {failure.action}</p>}
      {providers.length > 0 && <>
        <h3 className="font-medium">Current limits</h3>
        <dl className="space-y-2 text-xs">
          {providers.map((provider) => (
            <div key={provider.membershipId}>
              <dt>{provider.label}</dt>
              <dd className="tabular-nums text-muted-foreground">{accountUsageText(provider, now)}</dd>
            </div>
          ))}
        </dl>
      </>}
      <h3 className="font-medium">Last 30 days (tasks)</h3>
      {report && report.totals.length === 0 && <p className="text-xs text-muted-foreground">No runs yet.</p>}
      <ul className="flex flex-col gap-1">
        {report?.totals.map((total) => (
          <li key={total.membershipId} className="flex gap-2 text-xs tabular-nums">
            <span className="truncate">{providers.find((p) => p.membershipId === total.membershipId)?.label ?? total.membershipId}</span>
            <span className="ml-auto shrink-0 text-muted-foreground">
              {total.runs} runs, {total.usage && tokenTotal(total.usage) ? `${formatTokens(tokenTotal(total.usage))} tokens` : "tokens not reported"}, {Math.round(total.units)} usage units
            </span>
          </li>
        ))}
      </ul>
      <h3 className="font-medium">Routing suggestions</h3>
      {report && report.suggestions.length === 0 && <p className="text-xs text-muted-foreground">No suggestions yet. They appear after eight similar tasks.</p>}
      <ul className="flex flex-col gap-2">
        {report?.suggestions.map((suggestion) => (
          <li key={suggestion.maxScore} className="flex flex-col gap-1 rounded-md border p-2">
            <p>{suggestion.reason}</p>
            <p className="text-xs tabular-nums text-muted-foreground">Based on {suggestion.samples} tasks, {Math.round(suggestion.firstPassRate * 100)}% passed the first time.</p>
            <Button size="xs" variant="outline" className="self-start" disabled={applying} onClick={() => void apply(suggestion)}>Apply</Button>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">Previous settings are kept in routing.yaml.bak.</p>
    </>
  );
}
