import { useEffect, useState } from "react";
import { BookOpen, FolderKanban, Gauge, NotebookText, Palette, Server, Users } from "lucide-react";
import { BlurSwap } from "@/components/ui/BlurSwap";
import type { ProviderState, Workspace } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { NotificationSection } from "@/components/settings/NotificationSection";
import { UpdateSection } from "@/components/settings/UpdateSection";
import { StatusDot } from "@/components/shell/StatusDot";
import { accountQuotaRatio, effectiveWindowCount, nextQuotaExpiry, quotaTone } from "@/lib/accounts-summary";
import { accountState, accountUsageText } from "@/lib/copy";
import { toastFor } from "@/lib/view";

const TABS = [
  ["accounts", "AI accounts", Users, "Manage signed-in accounts, limits, and health checks."],
  ["project", "Project", FolderKanban, "Folders, verification commands, and setup for this repository."],
  ["notes", "Notes", NotebookText, "Vault location, note sync preferences, and project memory."],
  ["skills", "Skills", BookOpen, "Add, allow and manage the skills your agents can use."],
  ["usage", "Usage & routing", Gauge, "Usage history and default model routing behavior."],
  ["service", "Service", Server, "Background service status, updates, and notifications."],
  ["appearance", "Appearance", Palette, "Companion visibility, placement, and motion preferences."]
] as const;

const press = "active:scale-[0.97] duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)]";
const body = "flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4 q-scroll";

function ProjectPath({ name, path }: { name: string; path: string }) {
  const [feedback, setFeedback] = useState<string | null>(null);
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(null), 1600);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  async function copyPath() {
    try {
      await navigator.clipboard.writeText(path);
      setFeedback("Copied");
    } catch {
      setFeedback("Could not copy");
    }
  }

  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <h3 className="truncate font-medium">{name}</h3>
        <p className="break-all text-xs text-muted-foreground">{path}</p>
      </div>
      <Button variant="outline" className={press} onClick={copyPath} aria-live="polite">
        <BlurSwap valueKey={feedback ?? "idle"}>{feedback ?? "Copy path"}</BlurSwap>
      </Button>
    </div>
  );
}

const quotaBarClass = {
  neutral: "bg-foreground/45",
  warning: "bg-attention",
  danger: "bg-failed"
};

export function SettingsDialog({ open, onOpenChange, tab, onTabChange, workspace, error, syncing, onSync, providers, checking, onCheckHealth, onAddAccount, onResetCooldown, connected, serviceOutdated, servicePort, vaultSettings, notes, skills, skillsWaiting = 0, usage, routingControls, appearance, attachedFolders, workspaceVault, projectSetup, showApprovalSwitch = true }: {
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
  servicePort?: string | null;
  routingControls?: React.ReactNode;
  appearance?: React.ReactNode;
  vaultSettings?: React.ReactNode;
  notes: React.ReactNode;
  skills?: React.ReactNode;
  skillsWaiting?: number;
  usage: React.ReactNode;
  attachedFolders?: React.ReactNode;
  workspaceVault?: React.ReactNode;
  projectSetup?: React.ReactNode;
  showApprovalSwitch?: boolean;
}) {
  const [internalTab, setInternalTab] = useState("accounts");
  const activeTab = tab ?? internalTab;
  const [, title, , description] = TABS.find(([value]) => value === activeTab) ?? TABS[0];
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
      <DialogContent overlayClassName="bg-black/55 backdrop-blur-sm"
        className="flex h-[520px] max-h-[84vh] w-[720px] max-w-[92vw] flex-col gap-0 overflow-hidden rounded-[12px] border border-white/[0.11] bg-canvas p-0 surface-highlight sm:max-w-[720px] [&_[data-slot=dialog-close]]:active:scale-[0.97] [&_[data-slot=dialog-close]]:duration-[140ms] [&_[data-slot=dialog-close]]:ease-[cubic-bezier(0.23,1,0.32,1)]"
        onEscapeKeyDown={(event) => {
          if (event.target instanceof Element && event.target.closest("[data-folder-name-editing], [data-unsaved]")) {
            event.preventDefault();
          }
        }}>
        <DialogDescription className="sr-only">Choose a section to change your settings.</DialogDescription>
        <Tabs value={activeTab} onValueChange={handleTabChange} orientation="vertical" className="flex h-full min-h-0 flex-row gap-0">
          <div className="w-[190px] shrink-0 border-r border-white/[0.08] bg-sidebar p-3 flex flex-col gap-1 overflow-y-auto">
            <DialogTitle className="px-2.5 pb-2 pt-1 text-sm font-semibold">Settings</DialogTitle>
            <TabsList className="w-full justify-start gap-1 bg-transparent p-0">
              {TABS.map(([value, label, Icon]) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  className={`h-auto flex-none justify-start rounded-md px-2.5 py-2 text-[13px] font-medium text-muted-foreground hover:bg-accent/60 hover:text-foreground data-active:bg-elevated data-active:text-foreground data-active:shadow-none dark:data-active:bg-elevated dark:data-active:border-transparent group-data-[variant=default]/tabs-list:data-active:shadow-none transition-[color,background-color,transform,scale] ${press}`}
                >
                  <Icon className="size-4 shrink-0" aria-hidden="true" />
                  {label}
                  {value === "skills" && skillsWaiting > 0 && (
                    <span className="ml-auto text-xs text-attention">{skillsWaiting} to approve</span>
                  )}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
            <header className="shrink-0 border-b border-white/[0.06] px-5 py-3.5 pr-12">
              <h2 className="text-base font-semibold">{title}</h2>
              <p className="text-xs text-muted-foreground">{description}</p>
            </header>
            {failure && (
              <div role="alert" className="mx-5 mt-3 max-h-[30%] shrink-0 overflow-y-auto rounded-md border border-destructive/40 p-2 text-xs">
                <p className="font-medium">{failure.title}</p>
                <p className="whitespace-pre-line [overflow-wrap:anywhere]">{failure.description}</p>
                {failure.details && <details><summary className="cursor-pointer">Details</summary><p className="break-all font-mono">{failure.details}</p></details>}
              </div>
            )}
            <TabsContent value="accounts" className={body}>
              <ul className="flex flex-col gap-3">
                {providers.map((provider) => {
                  const state = accountState(provider, now);
                  const ratio = accountQuotaRatio(provider, now);
                  const pct = ratio === null ? 0 : Math.min(1, Math.max(0, ratio)) * 100;
                  return (
                    <li key={provider.membershipId} className="rounded-lg border border-white/[0.07] bg-surface p-3 flex flex-col gap-1.5">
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
                          className="h-[3px] w-full overflow-hidden rounded-full bg-white/[0.08]"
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
                        <Button size="xs" variant="outline" className={`self-start ${press}`} onClick={() => onResetCooldown(provider.membershipId)}>Reset limit</Button>
                      )}
                    </li>
                  );
                })}
              </ul>
              <div className="flex gap-2">
                <Button variant="outline" className={press} disabled={checking} onClick={onCheckHealth}>
                  <BlurSwap valueKey={checking ? "checking" : "idle"}>{checking ? "Checking..." : "Check again"}</BlurSwap>
                </Button>
                <Button variant="outline" className={press} disabled={!connected || serviceOutdated || !onAddAccount}
                  title={serviceOutdated ? "Restart the background service to add an account." : undefined}
                  onClick={onAddAccount}>Add account</Button>
              </div>
            </TabsContent>
            {/* Stays mounted so unsaved project setup edits survive switching tabs. */}
            <TabsContent value="project" forceMount className={`${body} data-[state=inactive]:hidden`}>
              {workspace ? (<>
                <ProjectPath key={workspace.rootPath} name={workspace.name} path={workspace.rootPath} />
                <Button variant="outline" className={`self-start ${press}`} disabled={syncing} onClick={() => onSync()}>Reload project settings</Button>
                {showApprovalSwitch && (
                  <label className="flex items-start gap-3">
                    <Switch className={`transition-[background-color,border-color,transform,scale] ${press}`} checked={workspace.allowBootstrapCommands} disabled={syncing} onCheckedChange={(value) => onSync(value)} />
                    <span className="flex flex-col">
                      <span>Allow project setup commands</span>
                      <span className="text-xs text-muted-foreground">Allow setup and test commands from this project to run on your computer without asking each time.</span>
                    </span>
                  </label>
                )}
                {attachedFolders}
                {workspaceVault}
                {projectSetup}
              </>) : <p className="text-muted-foreground">Add a project to change its settings.</p>}
            </TabsContent>
            {/* Stays mounted, so a note being written survives a look at another tab. */}
            <TabsContent value="notes" forceMount className={`${body} data-[state=inactive]:hidden`}>
              {vaultSettings}
              {notes}
            </TabsContent>
            <TabsContent value="skills" className={`${body} [overflow-anchor:none]`}>
              {skills}
            </TabsContent>
            <TabsContent value="usage" className={body}>
              {routingControls}
              {usage}
            </TabsContent>
            <TabsContent value="service" className={body}>
              <div className="rounded-lg border border-white/[0.07] bg-surface p-3.5">
                <div className="flex items-center justify-between gap-2 font-medium">
                  <p>{!connected ? "Not connected." : serviceOutdated ? "Running a different version." : "Connected."}</p>
                  <span className="text-xs text-muted-foreground">{servicePort ? `Port ${servicePort}` : null}</span>
                </div>
                <p className="my-3 text-xs text-muted-foreground">The background service keeps running after you close the window so tasks can finish. Stop it before uninstalling or updating the app yourself.</p>
                <Button variant="destructive" className={press} onClick={() => void window.acpBridge.stopServiceAndQuit()}>
                  Stop background service and quit
                </Button>
              </div>
              <UpdateSection />
              <NotificationSection />
            </TabsContent>
            <TabsContent value="appearance" className={body}>{appearance}</TabsContent>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
