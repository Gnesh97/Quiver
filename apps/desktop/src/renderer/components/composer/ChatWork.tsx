import { useState } from "react";
import { selectionSchema, type ModelCatalog, type ModelSelection } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ModelPicker } from "./ModelPicker";

/** Opening a task here links it to this chat. Quick task stays independent. */
export function ChatWork({ catalog, accountLabels, inherited, onStart }: {
  catalog: ModelCatalog;
  accountLabels: Record<string, string>;
  inherited: ModelSelection;
  onStart: (kind: "task" | "spec", request: string, selection?: ModelSelection) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<"task" | "spec">("task");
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
      if (await onStart(kind, draft.text.trim(), draft.selection)) {
        setDrafts(prev => ({ ...prev, [kind]: { text: "" } }));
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
        <Button disabled={busy || !valid} onClick={() => void start()}>{kind === "task" ? "Start task" : "Write spec"}</Button>
      </DialogContent>
    </Dialog>
  </>;
}
