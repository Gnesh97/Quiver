import { useEffect, useState } from "react";
import { ChartNoAxesColumn } from "lucide-react";
import type { ChatUsageReport } from "@acp/shared";
import { daemonApi, type DaemonConnection } from "@/api";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useComposerPopover } from "@/lib/composer-popover";
import { errorText } from "@/lib/copy";
import { formatTokens, usageSummary } from "@/lib/usage";

type Props = { conn: DaemonConnection; chatId: string };

export function UsagePopover(props: Props) {
  const [open, setOpen] = useComposerPopover("usage");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <TooltipProvider delayDuration={400}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="sm" className="text-muted-foreground">
                <ChartNoAxesColumn aria-hidden="true" />
                <span className="@max-[640px]:sr-only">Usage</span>
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">Usage</TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <PopoverContent side="bottom" align="end" aria-label="Usage" className="max-w-(--radix-popover-content-available-width)">
        {open && <UsageDetails {...props} />}
      </PopoverContent>
    </Popover>
  );
}

function UsageDetails({ conn, chatId }: Props) {
  const [result, setResult] = useState<{ report: ChatUsageReport } | { error: string } | null>(null);

  useEffect(() => {
    let active = true;
    daemonApi.getChatUsage(conn, chatId).then(
      report => { if (active) setResult({ report }); },
      (error: Error) => { if (active) setResult({ error: error.message }); },
    );
    return () => { active = false; };
  }, [conn, chatId]);

  if (!result) return <p role="status" className="text-xs text-muted-foreground">Loading usage...</p>;
  if ("error" in result) {
    const failure = errorText(result.error);
    return (
      <div className="space-y-1 text-xs">
        <p role="alert" className="text-failed">{failure.title}. {failure.action}</p>
        {failure.details && <details className="q-disclosure">
          <summary className="cursor-pointer">Details</summary>
          <p className="break-all font-mono">{failure.details}</p>
        </details>}
      </div>
    );
  }

  const { report } = result;
  const { total, rows } = usageSummary(report);
  const hasReportedUsage = Boolean(report.lead?.reportedTurns) || report.tasks.some(task => task.reportedRuns > 0);

  return (
    <div className="space-y-2 text-xs">
      {rows.length === 0 ? <p className="text-muted-foreground">Nothing used yet.</p> : (
        <dl className="space-y-2">
          {rows.map(({ id, label, detail }) => (
            <div key={id}>
              <dt className="truncate font-medium" title={label}>{label}</dt>
              <dd className="tabular-nums text-muted-foreground">{detail}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="flex justify-between gap-2 border-t pt-2 font-medium">
        <span>Total</span>
        <span className="tabular-nums">{hasReportedUsage || rows.length === 0 ? `${formatTokens(total)} tokens` : "Not reported"}</span>
      </div>
    </div>
  );
}
