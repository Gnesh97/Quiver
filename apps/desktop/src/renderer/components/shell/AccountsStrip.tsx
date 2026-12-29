import { useEffect, useState } from "react";
import type { ProviderState } from "@acp/shared";
import { ChevronsUpDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { BlurSwap } from "@/components/ui/BlurSwap";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { accountQuotaRatio, effectiveWindowCount, nextQuotaExpiry, quotaTone, summarizeAccounts } from "@/lib/accounts-summary";
import { accountState, limitText } from "@/lib/copy";
import { cn } from "@/lib/utils";
import { StatusDot } from "./StatusDot";

const press = "duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] active:scale-none! active:transform-[scale(0.97)]";
const quotaBarClass = {
  neutral: "bg-foreground/45",
  warning: "bg-attention",
  danger: "bg-failed"
};

export function AccountsStrip({
  providers, checking, onCheckHealth, onResetCooldown, onAddAccount, canAddAccount, addAccountHint
}: {
  providers: ProviderState[];
  checking: boolean;
  onCheckHealth: () => void;
  onResetCooldown: (id: string) => void;
  onAddAccount?: () => void;
  canAddAccount?: boolean;
  addAccountHint?: string;
}) {
  const [open, setPopoverOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const hasLimitedAccount = providers.some((provider) => provider.enabled && provider.healthStatus === "cooldown");
  const shouldTick = open || hasLimitedAccount;
  const expiryAt = shouldTick ? null : nextQuotaExpiry(providers, now);
  useEffect(() => {
    if (shouldTick) {
      const timer = window.setInterval(() => setNow(Date.now()), 1000);
      return () => window.clearInterval(timer);
    }
    if (expiryAt === null) return;
    const delay = Math.max(250, Math.min(2_147_483_647, expiryAt - Date.now() + 100));
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [shouldTick, expiryAt]);

  function setOpen(nextOpen: boolean) {
    if (nextOpen) setNow(Date.now());
    setPopoverOpen(nextOpen);
  }

  const summary = summarizeAccounts(providers, now);
  const triggerLabel = summary.warningBadge
    ? `AI accounts: ${summary.pillLabel}, ${summary.warningBadge}`
    : `AI accounts: ${summary.pillLabel}`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={triggerLabel}
          className={cn("flex w-full items-center gap-2 rounded-lg border border-white/[0.06] bg-surface px-2.5 py-1.5 text-left text-xs transition-[background-color,border-color,transform] hover:border-white/[0.12] hover:bg-elevated focus-visible:outline-2 focus-visible:outline-ring", press)}>
          <StatusDot tone={summary.tone} label={summary.warningBadge ?? summary.pillLabel} />
          <span className="truncate tabular-nums">{summary.pillLabel}</span>
          {summary.warningBadge && (
            <span className={cn("shrink-0 whitespace-nowrap rounded-full px-1.5 text-[11px] tabular-nums",
              hasLimitedAccount || summary.tone === "failed" ? "bg-failed/15 text-failed" : "bg-attention/15 text-attention")}>
              {summary.warningBadge}
            </span>
          )}
          <ChevronsUpDown aria-hidden="true" className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={8} aria-label="AI accounts"
        className="w-72 border-white/[0.10] bg-(--bg-glass) p-2.5 backdrop-blur-md surface-highlight">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-medium">AI accounts</h2>
          <Button type="button" variant="ghost" size="xs" disabled={checking} onClick={onCheckHealth}
            className={press} aria-label={checking ? "Checking..." : "Check again"}>
            <BlurSwap valueKey={checking ? "checking" : "idle"}>
              {checking ? "Checking..." : "Check again"}
            </BlurSwap>
          </Button>
        </div>
        {providers.length > 0 && (
          <ul className="mt-2 flex max-h-[50vh] flex-col gap-2 overflow-y-auto q-scroll">
            {providers.map((provider) => {
              const state = accountState(provider, now);
              const ratio = accountQuotaRatio(provider, now);
              const caption = limitText(provider, now) ?? (provider.windowLimit > 0
                ? `${effectiveWindowCount(provider, now)} of ${provider.windowLimit} runs used` : null);
              const isLimited = provider.enabled && provider.healthStatus === "cooldown";

              return (
                <li key={provider.membershipId} className="flex flex-col gap-1 rounded-md px-2 py-1 text-xs">
                  <div className="flex items-center gap-2">
                    <StatusDot tone={state.tone} label={state.label} />
                    <span className="truncate" title={provider.label}>{provider.label}</span>
                    <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{state.label}</span>
                  </div>
                  {ratio !== null && (
                    <div role="progressbar" aria-label={`Limit used for ${provider.label}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(ratio * 100)}
                      className="h-[3px] w-full overflow-hidden rounded-full bg-white/[0.08]">
                      <div className={cn("h-full rounded-full", quotaBarClass[quotaTone(ratio, provider.healthStatus)])}
                        style={{ width: `${ratio * 100}%` }} />
                    </div>
                  )}
                  {(caption || isLimited) && (
                    <div className="flex items-center justify-between gap-2">
                      {caption && <span className="tabular-nums text-muted-foreground">{caption}</span>}
                      {isLimited && (
                        <Button type="button" variant="ghost" size="xs" className={cn("ml-auto", press)}
                          aria-label={`Reset limit for ${provider.label}`} onClick={() => onResetCooldown(provider.membershipId)}>
                          Reset limit
                        </Button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {onAddAccount && (
          <div className="mt-2 border-t border-white/[0.10] pt-2">
            <Button type="button" variant="ghost" size="xs" className={cn("disabled:pointer-events-auto", press)}
              disabled={canAddAccount === false} title={addAccountHint} onClick={() => { setOpen(false); onAddAccount(); }}>
              Add account
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
