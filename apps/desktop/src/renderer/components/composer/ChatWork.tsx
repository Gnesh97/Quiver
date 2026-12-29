import { useState } from "react";
import { PermissionModeSchema, selectionSchema, type ModelCatalog, type ModelSelection, type PermissionMode } from "@acp/shared";
import { permissionModeHint, permissionModeLabel } from "@/lib/copy";
import { ComposerSelect } from "./Composer";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ModelPicker } from "./ModelPicker";

/** Opening a task here links it to this chat. Quick task stays independent. */
export function ChatWork({ catalog, accountLabels, inherited, outdated, onStart }: {
  catalog: ModelCatalog;
  accountLabels: Record<string, string>;
  inherited: ModelSelection;
  outdated?: boolean;
  onStart: (kind: "task" | "spec", request: string, selection?: ModelSelection, permissionMode?: PermissionMode) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<"task" | "spec">("task");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("auto_edit");
  const [drafts, setDrafts] = useState<Record<typeof kind, { text: string; selection?: ModelSelection }>>({
    task: { text: "" }, spec: { text: "" }
  });
  const [busy, setBusy] = useState(false);
  const draft = drafts[kind];
  const value = draft.selection ?? inherited;
  const valid = selectionSchema(catalog).safeParse(value).success && Boolean(draft.text.trim());
  async function start() {
    if (busy || !valid) return;
    setBusy(true);
    try {
      const nextPermission = kind === "task" && !outdated ? permissionMode : undefined;
      if (await onStart(kind, draft.text.trim(), draft.selection, nextPermission)) {
        setDrafts(prev => ({ ...prev, [kind]: { text: "" } }));
        if (kind === "task") setPermissionMode("auto_edit");
        setOpen(false);
      }
    } finally { setBusy(false); }
  }
  return <>
    <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(true)}>Start from chat</Button>
    <Dialog open={open} onOpenChange={next => { if (!busy) setOpen(next); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogTitle>Start from chat</DialogTitle>
        <DialogDescription>This uses the chat’s default task model unless you choose another one here.</DialogDescription>
        <div className="flex gap-2">
          {(["task", "spec"] as const).map(id =>
            <Button key={id} disabled={busy} variant={kind === id ? "default" : "outline"} aria-pressed={kind === id}
              onClick={() => setKind(id)}>{id === "task" ? "Task" : "Spec"}</Button>)}
        </div>
        <textarea className="min-h-24 rounded-md border bg-card p-2 text-sm" aria-label="Instructions" maxLength={8000}
          disabled={busy} value={draft.text} onChange={e => setDrafts({ ...drafts, [kind]: { ...draft, text: e.target.value } })} />
        <ModelPicker key={kind} label={kind === "task" ? "Task model" : "Spec model"} value={value} catalog={catalog}
          accountLabels={accountLabels} disabled={busy} onChange={selection => setDrafts({ ...drafts, [kind]: { ...draft, selection } })} />
        {kind === "task" && (
          <div className="space-y-1">
            <ComposerSelect
              label={outdated ? "Restart Quiver to update the background service before changing permission mode." : "Permission mode"}
              value={outdated ? "auto_edit" : permissionMode}
              disabled={busy || Boolean(outdated)}
              onChange={(value) => setPermissionMode(value as PermissionMode)}>
              {PermissionModeSchema.options.map((mode) => <option key={mode} value={mode}>{permissionModeLabel(mode)}</option>)}
            </ComposerSelect>
            {!outdated && permissionMode === "full_auto" && <p className="text-xs text-attention">{permissionModeHint(permissionMode)}</p>}
          </div>
        )}
        <Button disabled={busy || !valid} onClick={() => void start()}>{kind === "task" ? "Start task" : "Write spec"}</Button>
      </DialogContent>
    </Dialog>
  </>;
}
