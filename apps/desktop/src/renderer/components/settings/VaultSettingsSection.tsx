import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { UpdateVaultConfigInput, VaultConfig } from "@acp/shared";
import { FolderOpen, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { addSharedVaultFolder, removeSharedVaultFolder } from "@/lib/vault";
import { pickFolder } from "@/lib/folder-picker";

export interface VaultSettingsSectionProps {
  config: VaultConfig | null;
  saving: boolean;
  disabled: boolean;
  disabledHint?: string;
  error: string | null;
  onClearError: () => void;
  onSave: (input: UpdateVaultConfigInput) => Promise<boolean>;
  modelPicker?: ReactNode;
}

const buttonClass = "transition-[background-color,color,transform] duration-150 ease-out active:scale-[0.97]";
const modeButtonClass = "rounded-sm px-2 py-0.5 text-[11px] transition-[background-color,color,transform] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-ring active:scale-[0.97] disabled:opacity-50";

export function VaultSettingsSection({
  config, saving, disabled, disabledHint, error, onClearError, onSave, modelPicker,
}: VaultSettingsSectionProps) {
  const [localError, setLocalError] = useState<string | null>(null);
  const mountedRef = useRef(false);
  const pickerEpochRef = useRef(0);
  const controlsDisabled = saving || disabled;
  const shownError = localError ?? error;
  const rootPath = config?.rootPath;

  useLayoutEffect(() => {
    mountedRef.current = true;
    setLocalError(null);
    return () => {
      mountedRef.current = false;
      pickerEpochRef.current++;
    };
  }, [rootPath]);

  async function save(input: UpdateVaultConfigInput) {
    setLocalError(null);
    onClearError();
    await onSave(input);
  }

  async function handlePick(kind: "vault" | "shared") {
    const epoch = ++pickerEpochRef.current;
    const chosen = await pickFolder(rootPath ?? undefined).catch(() => undefined);
    if (!mountedRef.current || epoch !== pickerEpochRef.current || chosen === null) return;
    if (chosen === undefined) {
      setLocalError("Could not open the folder picker. Try again.");
      return;
    }
    if (kind === "vault") {
      await save({ rootPath: chosen });
      return;
    }
    if (!config || !rootPath) return;
    const result = addSharedVaultFolder(config.sharedFolders, rootPath, chosen);
    if (!result.ok) {
      setLocalError(result.error);
      return;
    }
    await save({ sharedFolders: result.next });
  }

  return (
    <section aria-label="Obsidian vault" className="flex flex-col gap-3 border-b pb-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Obsidian vault</h3>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Button type="button" size="xs" variant="outline" className={buttonClass}
            disabled={controlsDisabled} title={disabled ? disabledHint : undefined}
            onClick={() => void handlePick("vault")}>
            <FolderOpen className="size-3.5" aria-hidden="true" />Choose vault
          </Button>
          {rootPath && (
            <Button type="button" size="xs" variant="ghost" className={buttonClass}
              disabled={controlsDisabled} onClick={() => void save({ rootPath: null })}>
              Clear
            </Button>
          )}
        </div>
      </div>
      {rootPath ? (
        <p className="truncate font-mono text-[11px] text-subtle-foreground" title={rootPath}>{rootPath}</p>
      ) : (
        <p className="text-xs text-muted-foreground">Connect a local Obsidian vault so Quiver can read and update project notes.</p>
      )}
      {shownError && (
        <p role="alert" className="rounded-md border border-destructive/40 px-2.5 py-1.5 text-xs text-failed [overflow-wrap:anywhere]">{shownError}</p>
      )}
      {config && rootPath && (
        <>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium">Shared folders</span>
            <Button type="button" size="xs" variant="outline" className={buttonClass}
              disabled={controlsDisabled || config.sharedFolders.length >= 16}
              title={config.sharedFolders.length >= 16 ? "You can add up to 16 shared folders." : undefined}
              onClick={() => void handlePick("shared")}>
              <Plus className="size-3.5" aria-hidden="true" />Add folder
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">Shared folders stay read-only in chat and specs.</p>
          {config.sharedFolders.length > 0 && (
            <ul className="flex flex-col divide-y">
              {config.sharedFolders.map((folder) => (
                <li key={folder} className="flex min-w-0 items-center gap-2 py-1">
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground" title={folder}>{folder}</span>
                  <button type="button" aria-label={`Remove ${folder}`} disabled={controlsDisabled}
                    onClick={() => void save({ sharedFolders: removeSharedVaultFolder(config.sharedFolders, folder) })}
                    className="rounded-md p-1 text-muted-foreground transition-[background-color,color,transform] duration-150 ease-out hover:bg-accent hover:text-failed focus-visible:outline-2 focus-visible:outline-ring active:scale-[0.97] disabled:opacity-50">
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium">Update mode</span>
            <div role="group" aria-label="Vault update mode" className="inline-flex items-center rounded-md border bg-background/60 p-0.5">
              {(["preview", "direct_undo"] as const).map((mode) => (
                <button key={mode} type="button" aria-pressed={config.mode === mode} disabled={controlsDisabled}
                  onClick={() => void save({ mode })}
                  className={cn(modeButtonClass, config.mode !== mode
                    ? "text-muted-foreground hover:text-foreground"
                    : mode === "preview" ? "bg-secondary text-foreground font-medium" : "bg-attention/15 text-attention font-medium")}>
                  {mode === "preview" ? "Review first" : "Apply with Undo"}
                </button>
              ))}
            </div>
          </div>
          <label className="flex items-start justify-between gap-2 text-xs">
            <span className="flex flex-col gap-0.5">
              <span>{config.mode === "direct_undo" ? "Write and update notes automatically when tasks finish" : "Draft note updates when tasks finish"}</span>
              {config.mode === "direct_undo" && (
                <span className="text-muted-foreground">
                  {config.commitChanges
                    ? "Writes note changes without asking first and commits them in Git. You can still undo them."
                    : "Writes note changes without asking first. You can still undo them."}
                </span>
              )}
            </span>
            <Switch checked={config.autoQueueOnDone} disabled={controlsDisabled} className={buttonClass}
              onCheckedChange={(autoQueueOnDone) => void save({ autoQueueOnDone })} />
          </label>
          <label className="flex items-center justify-between gap-2 text-xs">
            Commit note changes in Git
            <Switch checked={config.commitChanges} disabled={controlsDisabled} className={buttonClass}
              onCheckedChange={(commitChanges) => void save({ commitChanges })} />
          </label>
          {modelPicker && <div className="flex flex-wrap items-center gap-2 text-xs">{modelPicker}</div>}
        </>
      )}
    </section>
  );
}
