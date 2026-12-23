import { useEffect, useState } from "react";
import type { ProviderState, Workspace } from "@acp/shared";

export interface TopBarProps {
  workspaces: Workspace[];
  selectedWorkspaceId: string;
  providers: ProviderState[];
  syncingConfig?: boolean;
  onSelectWorkspace: (id: string) => void;
  onAddWorkspace: () => void;
  onSyncConfig: (allowBootstrapCommands?: boolean) => void;
  onOpenPalette: () => void;
  onCheckHealth: () => void;
  onResetCooldown: (id: string) => void;
}

function cooldownLabel(provider: ProviderState, now: number) {
  if (!provider.cooldownUntil) return "cooldown";
  const seconds = Math.max(0, Math.ceil((Date.parse(provider.cooldownUntil) - now) / 1000));
  const minutes = String(Math.floor(seconds / 60)).padStart(2, "0");
  return `cooldown ${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

export function TopBar({
  workspaces,
  selectedWorkspaceId,
  providers,
  syncingConfig = false,
  onSelectWorkspace,
  onAddWorkspace,
  onSyncConfig,
  onOpenPalette,
  onCheckHealth,
  onResetCooldown
}: TopBarProps) {
  const [now, setNow] = useState(() => Date.now());
  const selectedWorkspace = workspaces.find((workspace) => workspace.id === selectedWorkspaceId);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <header className="flex flex-wrap items-center gap-2 border-b border-zinc-800 px-4 py-3">
      <span className="mr-2 font-semibold tracking-tight text-zinc-100">ACP cockpit</span>
      <select
        aria-label="Workspace"
        className="max-w-xs rounded border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-zinc-200"
        value={selectedWorkspaceId}
        onChange={(event) => onSelectWorkspace(event.target.value)}
      >
        <option value="">Select workspace...</option>
        {workspaces.map((workspace) => (
          <option key={workspace.id} value={workspace.id}>
            {workspace.name} ({workspace.rootPath})
          </option>
        ))}
      </select>
      <button className="rounded border border-zinc-700 px-3 py-1.5 text-zinc-200 hover:bg-zinc-800" onClick={onAddWorkspace}>
        Add Repo
      </button>
      {selectedWorkspace && (
        <>
          <button
            className="rounded border border-zinc-700 px-3 py-1.5 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
            disabled={syncingConfig}
            onClick={() => onSyncConfig()}
          >
            Sync .acp.yaml
          </button>
          <button
            title="Toggle .acp.yaml bootstrap and verify command execution"
            className={`rounded border px-3 py-1.5 disabled:opacity-50 ${
              selectedWorkspace.allowBootstrapCommands
                ? "border-emerald-700 text-emerald-300 hover:bg-emerald-950"
                : "border-zinc-700 text-zinc-300 hover:bg-zinc-800"
            }`}
            disabled={syncingConfig}
            onClick={() => onSyncConfig(!selectedWorkspace.allowBootstrapCommands)}
          >
            {selectedWorkspace.allowBootstrapCommands ? "Cmds: On" : "Cmds: Off"}
          </button>
        </>
      )}
      <button
        className="rounded border border-zinc-700 px-3 py-1.5 text-zinc-200 hover:bg-zinc-800"
        onClick={onOpenPalette}
        aria-label="Open command palette"
      >
        {navigator.platform.startsWith("Mac") ? "Cmd+K" : "Ctrl+K"}
      </button>
      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        {providers.map((provider) => {
          const colors = {
            healthy: "bg-emerald-500",
            cooldown: "bg-amber-500",
            unavailable: "bg-rose-500",
            unknown: "bg-zinc-500"
          };
          const isCooldown = provider.healthStatus === "cooldown";
          const label = isCooldown ? cooldownLabel(provider, now) : provider.healthStatus;
          return (
            <button
              key={provider.membershipId}
              title={isCooldown ? `Reset cooldown for ${provider.label}` : provider.label}
              disabled={!isCooldown}
              onClick={() => onResetCooldown(provider.membershipId)}
              className="flex items-center gap-1 rounded-full border border-zinc-700 px-2 py-1 text-xs text-zinc-300 enabled:hover:bg-zinc-800"
            >
              <span className={`size-1.5 rounded-full ${colors[provider.healthStatus]}`} />
              {provider.label}
              <span className="text-zinc-400">{label}{provider.enabled ? "" : " · disabled"}</span>
            </button>
          );
        })}
        <button className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800" onClick={onCheckHealth}>
          Check Health
        </button>
      </div>
    </header>
  );
}
