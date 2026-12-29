import { useLayoutEffect, useRef, useState } from "react";
import { SafeRelPathSchema, type Workspace } from "@acp/shared";
import { FolderOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { relativeSubpathInsideVault } from "@/lib/vault";
import { joinFolderPath, pickFolder } from "@/lib/folder-picker";

export interface WorkspaceVaultSectionProps {
  workspace: Workspace;
  vaultRoot: string | null;
  saving: boolean;
  disabled: boolean;
  disabledHint?: string;
  error: string | null;
  onClearError: () => void;
  onSave: (subpath: string | null) => Promise<boolean>;
  onOpenNotesSettings: () => void;
}

const buttonClass = "transition-[background-color,color,transform] duration-150 ease-out active:scale-[0.97]";

export function WorkspaceVaultSection({
  workspace, vaultRoot, saving, disabled, disabledHint, error, onClearError, onSave, onOpenNotesSettings,
}: WorkspaceVaultSectionProps) {
  const saved = workspace.vaultSubpath ?? "";
  const [draft, setDraft] = useState(saved);
  const [localError, setLocalError] = useState<string | null>(null);
  const mountedRef = useRef(false);
  const latestWorkspaceIdRef = useRef(workspace.id);
  const pickerEpochRef = useRef(0);
  const controlsDisabled = saving || disabled;
  const dirty = draft !== saved;
  const shownError = localError ?? error;

  useLayoutEffect(() => {
    mountedRef.current = true;
    latestWorkspaceIdRef.current = workspace.id;
    setDraft(saved);
    setLocalError(null);
    return () => {
      mountedRef.current = false;
      pickerEpochRef.current++;
    };
  }, [workspace.id, vaultRoot, saved]);

  function reset() {
    setDraft(saved);
    setLocalError(null);
    onClearError();
  }

  async function save(value: string | null) {
    setLocalError(null);
    onClearError();
    setDraft(value ?? "");
    await onSave(value);
  }

  async function handlePick() {
    if (!vaultRoot) return;
    const epoch = ++pickerEpochRef.current;
    const startPath = workspace.vaultSubpath ? joinFolderPath(vaultRoot, workspace.vaultSubpath) : vaultRoot;
    const chosen = await pickFolder(startPath).catch(() => undefined);
    if (!mountedRef.current || latestWorkspaceIdRef.current !== workspace.id ||
        epoch !== pickerEpochRef.current || chosen === null) return;
    if (chosen === undefined) {
      setLocalError("Could not open the folder picker. Try again.");
      return;
    }
    const result = relativeSubpathInsideVault(vaultRoot, chosen);
    if (!result.ok) {
      setLocalError(result.error);
      return;
    }
    await save(result.subpath);
  }

  function handleSave() {
    const value = draft.trim() || null;
    if (value && !SafeRelPathSchema.safeParse(value).success) {
      setLocalError("Enter a folder path inside the vault, such as Projects/MyApp.");
      return;
    }
    if (value) {
      const segments = value.replace(/\\/g, "/").split("/").filter(Boolean);
      if (segments.length === 0 || segments.every((segment) => segment === ".")) {
        setLocalError("Choose a folder inside your vault, not the vault root itself.");
        return;
      }
    }
    if (value && /(?:^|[\\/])\.(git|obsidian|trash)(?:[\\/]|$)/i.test(value)) {
      setLocalError("Protected folders cannot be used here.");
      return;
    }
    void save(value);
  }

  return (
    <section aria-label="Project vault folder" className="flex flex-col gap-2.5 border-t pt-3">
      <h3 className="font-medium">Project notes folder</h3>
      {!vaultRoot ? (
        <>
          <p className="text-xs text-muted-foreground">Choose an Obsidian vault in Notes settings to link this project.</p>
          <Button type="button" size="xs" variant="outline" className={`self-start ${buttonClass}`} onClick={onOpenNotesSettings}>
            Open Notes settings
          </Button>
        </>
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <input type="text" aria-label="Vault subfolder path" placeholder="Projects/MyApp"
              value={draft} data-unsaved={dirty ? "" : undefined}
              disabled={controlsDisabled} title={disabled ? disabledHint : undefined}
              onChange={(event) => {
                setDraft(event.currentTarget.value);
                setLocalError(null);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape") reset();
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (dirty) handleSave();
                }
              }}
              className="h-8 min-w-36 flex-1 rounded-md border bg-background px-2 font-mono text-xs transition-[border-color,background-color] duration-150 ease-out focus:border-ring focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50" />
            <Button type="button" size="xs" variant="outline" className={buttonClass}
              disabled={controlsDisabled} onClick={() => void handlePick()}>
              <FolderOpen className="size-3.5" aria-hidden="true" />Choose
            </Button>
            {dirty && (
              <Button type="button" size="xs" className={buttonClass} disabled={controlsDisabled} onClick={handleSave}>
                Save
              </Button>
            )}
            {workspace.vaultSubpath && (
              <Button type="button" size="xs" variant="ghost" className={buttonClass}
                disabled={controlsDisabled} onClick={() => void save(null)}>
                Clear
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">Note updates only write inside this folder.</p>
        </>
      )}
      {shownError && (
        <p role="alert" className="rounded-md border border-destructive/40 px-2.5 py-1.5 text-xs text-failed [overflow-wrap:anywhere]">{shownError}</p>
      )}
    </section>
  );
}
