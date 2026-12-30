import type { ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";
import { PermissionModeSchema, type PermissionMode, type ProviderState } from "@acp/shared";
import { StatusDot } from "@/components/shell/StatusDot";
import { BlurSwap } from "@/components/ui/BlurSwap";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { summarizeAccounts } from "@/lib/accounts-summary";
import { useComposerPopover } from "@/lib/composer-popover";
import { permissionModeHint, permissionModeLabel } from "@/lib/copy";
import { cn } from "@/lib/utils";

export interface WorkerMenuPopoverProps {
  summary: string;
  permissionMode: PermissionMode;
  onPermissionModeChange?: (mode: PermissionMode) => void;
  outdatedDaemon?: boolean;
  providers: ProviderState[];
  modelPicker?: ReactNode;
  autoWake?: boolean;
  onAutoWakeChange?: (next: boolean) => void;
  separateWorkFolder?: boolean;
  onSeparateWorkFolderChange?: (next: boolean) => void;
  actions?: ReactNode;
  disabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

const press = "active:scale-[0.97] active:[scale:none]! active:transform-[scale(0.97)] transition-[color,background-color,border-color,transform] duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)]";

export function WorkerMenuPopover({
  summary, permissionMode, onPermissionModeChange, outdatedDaemon, providers, modelPicker,
  autoWake, onAutoWakeChange, separateWorkFolder, onSeparateWorkFolderChange, actions, disabled, open, onOpenChange
}: WorkerMenuPopoverProps) {
  const [sharedOpen, setSharedOpen] = useComposerPopover("worker", open === undefined);
  return (
    <Popover open={open ?? sharedOpen} onOpenChange={next => {
      if (open === undefined) setSharedOpen(next);
      onOpenChange?.(next);
    }}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={`Worker · ${summary}`} disabled={disabled}
          className={cn(
            "inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.04] px-2 text-xs text-muted-foreground hover:bg-white/[0.08] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50",
            press, permissionMode === "full_auto" && "border-attention/40 bg-attention/10 text-attention hover:bg-attention/15 hover:text-attention"
          )}>
          <SlidersHorizontal className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="flex min-w-0 max-w-36 items-center gap-1 truncate">
            Worker · <BlurSwap valueKey={summary} className="min-w-0"><span className="truncate">{summary}</span></BlurSwap>
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} aria-label="Worker settings"
        className="composer-pop flex w-80 max-w-(--radix-popover-content-available-width) flex-col gap-3 border-white/[0.10] bg-(--bg-glass) p-3 backdrop-blur-md surface-highlight">
        <div className="flex min-w-0 flex-col items-start gap-1.5">
          {modelPicker}
          <WorkerReadiness providers={providers} />
        </div>
        {onPermissionModeChange && (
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
        )}
        {onAutoWakeChange && (
          <label className="flex items-center justify-between gap-2 text-xs">
            Reply when finished
            <Switch size="sm" checked={autoWake ?? false} onCheckedChange={onAutoWakeChange} className={press} />
          </label>
        )}
        {(onSeparateWorkFolderChange || separateWorkFolder !== undefined) && (
          <label className="flex items-center justify-between gap-2 text-xs">
            Separate work folder
            <Switch size="sm" checked={separateWorkFolder ?? false} onCheckedChange={onSeparateWorkFolderChange}
              disabled={!onSeparateWorkFolderChange} className={press} />
          </label>
        )}
        {actions != null && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-white/[0.10] pt-2">{actions}</div>
        )}
      </PopoverContent>
    </Popover>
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
