import type { ReactNode } from "react";
import { PermissionModeSchema, type PermissionMode, type ProviderState } from "@acp/shared";
import { StatusDot } from "@/components/shell/StatusDot";
import { Switch } from "@/components/ui/switch";
import { summarizeAccounts } from "@/lib/accounts-summary";
import { permissionModeHint, permissionModeLabel } from "@/lib/copy";
import { cn } from "@/lib/utils";

export interface WorkerSettingsProps {
  permissionMode: PermissionMode;
  onPermissionModeChange: (mode: PermissionMode) => void;
  outdatedDaemon?: boolean;
  providers: ProviderState[];
  autoWake?: boolean;
  onAutoWakeChange?: (next: boolean) => void;
  actions?: ReactNode;
}

const press = "active:scale-[0.97] active:[scale:none]! active:transform-[scale(0.97)] transition-[color,background-color,border-color,transform] duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)]";

export function WorkerSettings({
  permissionMode, onPermissionModeChange, outdatedDaemon, providers, autoWake, onAutoWakeChange, actions
}: WorkerSettingsProps) {
  return (
    <div className="flex shrink-0 flex-col gap-3 pt-2">
      <WorkerReadiness providers={providers} />
      <div className="flex flex-col gap-1">
        <fieldset disabled={outdatedDaemon} className="flex min-w-0 flex-wrap gap-0.5 rounded-lg bg-background/60 p-0.5">
          <legend className="sr-only">Permission mode</legend>
          {PermissionModeSchema.options.map((mode) => (
            <button key={mode} type="button" aria-pressed={permissionMode === mode} onClick={() => onPermissionModeChange(mode)}
              className={cn("min-h-6 flex-1 rounded-md px-1.5 text-xs whitespace-nowrap text-muted-foreground hover:bg-white/[0.08] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50",
                press, permissionMode === mode && (mode === "full_auto"
                  ? "bg-attention/10 text-attention hover:bg-attention/15 hover:text-attention"
                  : "bg-secondary text-foreground"))}>
              {permissionModeLabel(mode)}
            </button>
          ))}
        </fieldset>
        <p className="px-0.5 text-[11px] text-subtle-foreground">{permissionModeHint(permissionMode)}</p>
      </div>
      {onAutoWakeChange && (
        <label className="flex items-center justify-between gap-2 text-xs">
          Reply when finished
          <Switch size="sm" checked={autoWake ?? false} onCheckedChange={onAutoWakeChange} className={press} />
        </label>
      )}
      <label className="flex items-center justify-between gap-2 text-xs">
        Separate work folder
        <Switch size="sm" checked disabled />
      </label>
      {actions != null && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-white/[0.10] pt-2">{actions}</div>
      )}
    </div>
  );
}

function WorkerReadiness({ providers }: { providers: ProviderState[] }) {
  const ready = providers.filter((provider) => provider.enabled && provider.healthStatus === "healthy").length;
  const accounts = summarizeAccounts(providers.filter((provider) => provider.healthStatus !== "unavailable"), Date.now());

  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
      <StatusDot tone={ready ? "ready" : "idle"} label={ready ? "Ready" : "None ready"} />
      <span>{ready} {ready === 1 ? "account" : "accounts"} ready</span>
      {accounts.warningBadge && <span className="rounded-full bg-attention/10 px-1.5 text-attention">Usage limit warning</span>}
    </div>
  );
}
