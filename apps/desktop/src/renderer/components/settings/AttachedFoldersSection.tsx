import { useEffect, useRef, useState } from "react";
import type { AttachedFolder, AttachedFolderAccess, AttachedFolderInput, Workspace } from "@acp/shared";
import { AlertTriangle, FolderPlus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { applyDraftLabels, shouldApplyPickerResult, withAddedFolder, withRemovedFolder, withUpdatedFolder } from "@/lib/attached-folders";
import { parentDir, pickFolder } from "@/lib/folder-picker";
import { cn } from "@/lib/utils";

const MAX_ATTACHED_FOLDERS = 12;
const noFolders: AttachedFolder[] = [];
const accessButtonClass = "rounded-sm px-2 py-0.5 text-[11px] transition-[background-color,color,transform] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-ring active:scale-[0.97] disabled:opacity-50";

export function AttachedFoldersSection({ workspace, saving, disabled, disabledHint, error, onClearError, onSave }: {
  workspace: Workspace;
  saving: boolean;
  disabled: boolean;
  disabledHint?: string;
  error: string | null;
  onClearError: () => void;
  onSave: (folders: AttachedFolderInput[]) => Promise<boolean>;
}) {
  const folders = workspace.attachedFolders ?? noFolders;
  const mountedRef = useRef(true);
  const latestWorkspaceIdRef = useRef(workspace.id);
  const latestFoldersRef = useRef(folders);
  const [draftLabels, setDraftLabels] = useState<Record<string, string>>({});
  const latestDraftsRef = useRef(draftLabels);
  const [limitError, setLimitError] = useState<string | null>(null);
  latestWorkspaceIdRef.current = workspace.id;
  latestFoldersRef.current = folders;
  latestDraftsRef.current = draftLabels;
  const controlsDisabled = saving || disabled;
  const atLimit = folders.length >= MAX_ATTACHED_FOLDERS;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setDraftLabels({});
    setLimitError(null);
  }, [workspace.id]);

  useEffect(() => {
    setDraftLabels((current) => {
      const savedById = new Map(folders.map((folder) => [folder.id, folder.label]));
      const nextEntries = Object.entries(current).filter(([id, value]) => {
        const saved = savedById.get(id);
        return saved !== undefined && value !== saved;
      });
      return nextEntries.length === Object.keys(current).length ? current : Object.fromEntries(nextEntries);
    });
    if (folders.length < MAX_ATTACHED_FOLDERS) setLimitError(null);
  }, [folders]);

  function setDraftLabel(id: string, label: string) {
    setDraftLabels((current) => ({ ...current, [id]: label }));
  }

  function mergedFolders(extra?: { id: string; label: string }): AttachedFolder[] {
    const drafts = extra ? { ...latestDraftsRef.current, [extra.id]: extra.label } : latestDraftsRef.current;
    return applyDraftLabels(latestFoldersRef.current, drafts);
  }

  async function saveAndClearDrafts(next: AttachedFolderInput[]) {
    const ok = await onSave(next);
    if (ok && mountedRef.current) setDraftLabels({});
  }

  async function handleAdd() {
    const openedWorkspaceId = workspace.id;
    if (latestFoldersRef.current.length >= MAX_ATTACHED_FOLDERS) {
      setLimitError(`You can attach up to ${MAX_ATTACHED_FOLDERS} folders.`);
      return;
    }
    const lastAttached = latestFoldersRef.current.at(-1)?.path;
    const startPath = (lastAttached ? parentDir(lastAttached) : undefined) ?? parentDir(workspace.rootPath);
    const chosen = await pickFolder(startPath);
    if (chosen === null || !shouldApplyPickerResult(openedWorkspaceId, latestWorkspaceIdRef.current, mountedRef.current)) return;
    if (latestFoldersRef.current.length >= MAX_ATTACHED_FOLDERS) {
      setLimitError(`You can attach up to ${MAX_ATTACHED_FOLDERS} folders.`);
      return;
    }
    setLimitError(null);
    onClearError();
    await saveAndClearDrafts(withAddedFolder(mergedFolders(), chosen));
  }

  function commitLabel(folder: AttachedFolder, value: string) {
    if (controlsDisabled) return;
    const next = value.trim() || folder.label;
    if (next !== value) setDraftLabel(folder.id, next);
    if (next === folder.label) return;
    onClearError();
    void saveAndClearDrafts(withUpdatedFolder(mergedFolders({ id: folder.id, label: next }), folder.id, { label: next }));
  }

  function changeAccess(folder: AttachedFolder, access: AttachedFolderAccess) {
    const merged = mergedFolders();
    const target = merged.find((entry) => entry.id === folder.id);
    if (folder.access === access && (!target || target.label === folder.label)) return;
    onClearError();
    void saveAndClearDrafts(withUpdatedFolder(merged, folder.id, { access }));
  }

  function removeFolder(folder: AttachedFolder) {
    onClearError();
    void saveAndClearDrafts(withRemovedFolder(mergedFolders(), folder.id));
  }

  const shownError = limitError ?? error;

  return (
    <section aria-label="Attached folders" className="flex flex-col gap-2.5 border-t pt-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-baseline gap-2 font-medium">
          Attached folders
          {folders.length > 0 && <span className="text-xs font-normal tabular-nums text-muted-foreground">{folders.length}</span>}
        </h3>
        <Button type="button" size="xs" variant="outline" className="transition-transform duration-150 ease-out active:scale-[0.97]"
          disabled={controlsDisabled || atLimit}
          title={disabled ? disabledHint : atLimit ? `You can attach up to ${MAX_ATTACHED_FOLDERS} folders.` : undefined}
          onClick={() => void handleAdd()}>
          <FolderPlus className="size-3.5" aria-hidden="true" />Add folder
        </Button>
      </div>
      {shownError && <p role="alert" className="rounded-md border border-destructive/40 px-2.5 py-1.5 text-xs text-failed [overflow-wrap:anywhere]">{shownError}</p>}
      {atLimit && (
        <p className="text-xs text-muted-foreground">Maximum of {MAX_ATTACHED_FOLDERS} attached folders reached. Remove one to add another.</p>
      )}
      {folders.length === 0 ? (
        <p className="text-xs text-muted-foreground">Give agents access to folders outside this project, such as docs or shared notes. Folders start read-only.</p>
      ) : (
        <ul className="flex flex-col divide-y">
          {folders.map((folder) => {
            const draft = draftLabels[folder.id] ?? folder.label;
            const readWrite = folder.access === "read-write";
            return (
              <li key={folder.id} className="flex flex-col gap-1.5 py-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <input type="text" aria-label={`Folder name for ${folder.label}`} maxLength={80} disabled={controlsDisabled}
                    value={draft} data-folder-name-editing={draft !== folder.label ? "" : undefined}
                    onChange={(event) => setDraftLabel(folder.id, event.currentTarget.value)}
                    onBlur={(event) => commitLabel(folder, event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return;
                      if (event.key === "Escape") setDraftLabel(folder.id, folder.label);
                      if (event.key === "Enter") {
                        event.preventDefault();
                        event.currentTarget.blur();
                      }
                    }}
                    className="h-7 min-w-28 flex-1 rounded-md border border-transparent bg-transparent px-1.5 text-sm font-medium transition-[border-color,background-color] duration-150 ease-out hover:border-input focus:border-ring focus:bg-background focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50" />
                  <div role="group" aria-label={`Access for ${folder.label}`} className="inline-flex shrink-0 items-center rounded-md border bg-background/60 p-0.5">
                    <button type="button" aria-pressed={!readWrite} disabled={controlsDisabled}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => changeAccess(folder, "read-only")}
                      className={cn(accessButtonClass, readWrite ? "text-muted-foreground hover:text-foreground" : "bg-secondary text-foreground font-medium")}>
                      Read-only
                    </button>
                    <button type="button" aria-pressed={readWrite} disabled={controlsDisabled}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => changeAccess(folder, "read-write")}
                      className={cn(accessButtonClass, readWrite ? "bg-attention/15 text-attention font-medium" : "text-muted-foreground hover:text-foreground")}>
                      Read &amp; write
                    </button>
                  </div>
                  <button type="button" aria-label={`Remove ${folder.label}`} disabled={controlsDisabled}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => removeFolder(folder)}
                    className="rounded-md p-1 text-muted-foreground transition-[background-color,color,transform] duration-150 ease-out hover:bg-accent hover:text-failed focus-visible:outline-2 focus-visible:outline-ring active:scale-[0.97] disabled:opacity-50">
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
                <p className="truncate font-mono text-[11px] text-subtle-foreground" title={folder.path}>{folder.path}</p>
                {readWrite && (
                  <p className="flex items-start gap-1.5 text-xs text-attention">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                    <span>Tasks in Auto-edit or Full auto can edit files here with Claude or Antigravity. Codex, chat, specs, and Ask mode stay read-only.</span>
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
