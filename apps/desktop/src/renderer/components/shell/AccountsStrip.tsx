import { useEffect, useState } from "react";
import type { ProviderState } from "@acp/shared";
import { accountState, limitText } from "@/lib/copy";
import { StatusDot } from "./StatusDot";

export function AccountsStrip({ providers, checking, onCheckHealth, onResetCooldown }: {
  providers: ProviderState[];
  checking: boolean;
  onCheckHealth: () => void;
  onResetCooldown: (id: string) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <section aria-label="AI accounts" className="flex flex-col gap-0.5">
      <div className="flex items-center justify-between px-2">
        <h2 className="text-xs font-medium text-subtle-foreground">AI accounts</h2>
        <button type="button" disabled={checking} onClick={onCheckHealth} className="min-h-6 rounded px-1 text-xs disabled:opacity-50 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
          {checking ? "Checking..." : "Check again"}
        </button>
      </div>
      {providers.map((provider) => {
        const state = accountState(provider, now);
        const isLimited = provider.enabled && provider.healthStatus === "cooldown";
        return (
          <button key={provider.membershipId} type="button" disabled={!isLimited}
            title={isLimited ? `Reset the limit for ${provider.label}` : [provider.lastError ?? provider.label, limitText(provider, now)].filter(Boolean).join("\n")}
            onClick={() => onResetCooldown(provider.membershipId)}
            className="flex items-center gap-2 rounded-md px-2 py-1 text-left text-xs enabled:hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default">
            <StatusDot tone={state.tone} label={state.label} />
            <span className="truncate">{provider.label}</span>
            <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{state.label}</span>
          </button>
        );
      })}
    </section>
  );
}
