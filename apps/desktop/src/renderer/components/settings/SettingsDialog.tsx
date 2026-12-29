import { useEffect, useState } from "react";
import { m } from "motion/react";
import type { ProviderState, Workspace } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { NotificationSection } from "@/components/settings/NotificationSection";
import { UpdateSection } from "@/components/settings/UpdateSection";
import { StatusDot } from "@/components/shell/StatusDot";
import { accountQuotaRatio, effectiveWindowCount, nextQuotaExpiry, quotaTone } from "@/lib/accounts-summary";
import { accountState, accountUsageText } from "@/lib/copy";
import { SPRING_TAB } from "@/lib/motion";
import { toastFor } from "@/lib/view";

const TABS = [
  ["accounts", "AI accounts"],
  ["project", "Project"],
  ["notes", "Notes"],
  ["usage", "Usage & routing"],
  ["service", "Service"]
] as const;

const quotaBarClass = {
  neutral: "bg-foreground/45",
  warning: "bg-attention",
  danger: "bg-failed"
};

export function SettingsDialog({ open, onOpenChange, tab, onTabChange, workspace, error, syncing, onSync, providers, checking, onCheckHealth, onAddAccount, onResetCooldown, connected, serviceOutdated, vaultSettings, notes, usage, attachedFolders, workspaceVault, projectSetup, showApprovalSwitch = true }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tab?: string;
  onTabChange?: (tab: string) => void;
  workspace: Workspace | undefined;
  error: string | null;
  syncing: boolean;
  onSync: (allowBootstrapCommands?: boolean) => void;
  providers: ProviderState[];
  checking: boolean;
  onCheckHealth: () => void;
  onAddAccount?: () => void;
  onResetCooldown: (id: string) => void;
  connected: boolean;
  serviceOutdated: boolean;
  vaultSettings?: React.ReactNode;
  notes: React.ReactNode;
  usage: React.ReactNode;
  attachedFolders?: React.ReactNode;
  workspaceVault?: React.ReactNode;
  projectSetup?: React.ReactNode;
  showApprovalSwitch?: boolean;
}) {
  const [internalTab, setInternalTab] = useState("accounts");
  const activeTab = tab ?? internalTab;
  const handleTabChange = (next: string) => {
    setInternalTab(next);
    onTabChange?.(next);
  };

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!open) return;

    let timer: number | undefined;
    function refreshQuotaClock() {
      const currentTime = Date.now();
      setNow(currentTime);
      const expiry = nextQuotaExpiry(providers.map((provider) => ({ ...provider, enabled: true })), currentTime);
      if (expiry !== null) {
        const delay = Math.min(2_147_483_647, expiry - currentTime);
        timer = window.setTimeout(refreshQuotaClock, delay);
      }
    }

    refreshQuotaClock();
    return () => window.clearTimeout(timer);
  }, [open, providers]);

  const failure = error ? toastFor(error) : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-md"
        onEscapeKeyDown={(event) => {
          if (event.target instanceof HTMLInputElement &&
              (event.target.hasAttribute("data-folder-name-editing") || event.target.hasAttribute("data-unsaved"))) {
            event.preventDefault();
          }
        }}>
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription>AI accounts, this project and the background service.</DialogDescription>
        </DialogHeader>
        {failure && (
          <div role="alert" className="rounded-md border border-destructive/40 p-2 text-xs">
            <p className="font-medium">{failure.title}</p>
            <p className="whitespace-pre-line [overflow-wrap:anywhere]">{failure.description}</p>
            {failure.details && <details><summary className="cursor-pointer">Details</summary><p className="break-all font-mono">{failure.details}</p></details>}
          </div>
        )}
        <Tabs value={activeTab} onValueChange={handleTabChange} className="min-w-0 gap-3">
          <TabsList className="h-auto w-full flex-wrap rounded-lg border border-white/[0.06] bg-frame/70 p-0.5">
            {TABS.map(([value, label]) => (
              <TabsTrigger
                key={value}
                value={value}
                className="relative overflow-visible bg-transparent shadow-none data-active:bg-transparent dark:data-active:bg-transparent dark:data-active:border-transparent data-active:shadow-none"
              >
                {activeTab === value && (
                  <m.span
                    layoutId="settings-active-tab"
                    transition={SPRING_TAB}
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 rounded-md bg-elevated surface-highlight"
                  />
                )}
                <span className="relative z-10">{label}</span>
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="accounts" className="flex flex-col gap-3">
            <ul className="flex flex-col divide-y">
              {providers.map((provider) => {
                const state = accountState(provider, now);
                const ratio = accountQuotaRatio(provider, now);
                const pct = ratio === null ? 0 : Math.min(1, Math.max(0, ratio)) * 100;
                return (
                  <li key={provider.membershipId} className="flex flex-col gap-1 py-2">
                    <div className="flex items-center gap-2">
                      <StatusDot tone={state.tone} label={state.label} />
                      <span className="truncate font-medium" title={provider.label}>{provider.label}</span>
                      <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{state.label}</span>
                    </div>
                    <p className="text-xs tabular-nums text-muted-foreground">
                      {accountUsageText({ ...provider, windowCount: effectiveWindowCount(provider, now) }, now)}
                    </p>
                    {ratio !== null && (
                      <div
                        className="h-1 w-full overflow-hidden rounded-full bg-white/[0.08]"
                        role="progressbar"
                        aria-label={`${provider.label} quota used`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(pct)}
                      >
                        <div
                          className={`h-full rounded-full transition-[width] duration-150 ease-out ${quotaBarClass[quotaTone(ratio, provider.healthStatus)]}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    )}
                    {provider.lastError && <p className="break-words text-xs text-failed">{provider.lastError}</p>}
                    {provider.healthStatus === "cooldown" && (
                      <Button size="xs" variant="outline" className="self-start" onClick={() => onResetCooldown(provider.membershipId)}>Reset limit</Button>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className="flex gap-2">
              <Button variant="outline" disabled={checking} onClick={onCheckHealth}>{checking ? "Checking..." : "Check again"}</Button>
              <Button variant="outline" disabled={!connected || serviceOutdated || !onAddAccount}
                title={serviceOutdated ? "Restart the background service to add an account." : undefined}
                onClick={onAddAccount}>Add account</Button>
            </div>
          </TabsContent>
          {/* Stays mounted so unsaved project setup edits survive switching tabs. */}
          <TabsContent value="project" forceMount className="flex flex-col gap-3 data-[state=inactive]:hidden">
            {workspace ? (<>
              <h3 className="font-medium">{workspace.name}</h3>
              <Button variant="outline" className="self-start" disabled={syncing} onClick={() => onSync()}>Reload project settings</Button>
              {showApprovalSwitch && (
                <label className="flex items-start gap-3">
                  <Switch checked={workspace.allowBootstrapCommands} disabled={syncing} onCheckedChange={(value) => onSync(value)} />
                  <span className="flex flex-col">
                    <span>Allow project setup commands</span>
                    <span className="text-xs text-muted-foreground">These run commands written in this repository's .acp.yaml on your computer. Agents may also run its test commands without asking.</span>
                  </span>
                </label>
              )}
              {attachedFolders}
              {workspaceVault}
              {projectSetup}
            </>) : <p className="text-muted-foreground">Add a project to change its settings.</p>}
          </TabsContent>
          {/* Stays mounted, so a note being written survives a look at another tab. */}
          <TabsContent value="notes" forceMount className="flex max-h-[28rem] min-h-0 flex-col gap-3 overflow-y-auto data-[state=inactive]:hidden">
            {vaultSettings}
            {notes}
          </TabsContent>
          <TabsContent value="usage" className="flex flex-col gap-3">{usage}</TabsContent>
          <TabsContent value="service" className="flex flex-col gap-3">
            <p>{!connected ? "Not connected." : serviceOutdated ? "Running, from another version of the app." : "Running."}</p>
            <p className="text-xs text-muted-foreground">It keeps running after you close the window, so tasks can finish. Stop it before you uninstall the app or run an installer yourself.</p>
            <Button variant="destructive" className="self-start" onClick={() => void window.acpBridge.stopServiceAndQuit()}>
              Stop background service and quit
            </Button>
            <UpdateSection />
            <NotificationSection />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
