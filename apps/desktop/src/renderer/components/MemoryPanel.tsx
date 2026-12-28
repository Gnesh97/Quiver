import { useState } from "react";
import { MemoryKindSchema } from "@acp/shared";
import type { CreateMemoryInput, MemoryItem, MemoryKind, PlaybookSuggestion, SavePlaybookInput } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { field } from "@/lib/field";

export interface MemoryFilter {
  q: string;
  includeSuperseded: boolean;
}

interface MemoryPanelProps {
  problems: PlaybookSuggestion[];
  onSaveProblem: (signature: string, input: SavePlaybookInput) => Promise<boolean>;
  onIgnoreProblem: (signature: string) => Promise<boolean>;
  items: MemoryItem[];
  filter: MemoryFilter;
  onFilterChange: (filter: MemoryFilter) => void;
  onAdd: (input: CreateMemoryInput) => Promise<boolean>;
  onSupersede: (id: string, input: CreateMemoryInput) => Promise<boolean>;
}


function MemoryForm({ initial, submitLabel, onSubmit, onCancel }: {
  initial?: MemoryItem;
  submitLabel: string;
  onSubmit: (input: CreateMemoryInput) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<MemoryKind>(initial?.kind ?? "note");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [content, setContent] = useState(initial?.content ?? "");
  const [tags, setTags] = useState(initial?.tags.join(", ") ?? "");
  const [saving, setSaving] = useState(false);
  const dirty = title !== (initial?.title ?? "") || content !== (initial?.content ?? "") || tags !== (initial?.tags.join(", ") ?? "") || kind !== (initial?.kind ?? "note");

  async function submit() {
    setSaving(true);
    const saved = await onSubmit({
      kind,
      title: title.trim(),
      content: content.trim(),
      tags: tags.split(",").map((tag) => tag.trim()).filter(Boolean)
    });
    setSaving(false);
    if (saved) onCancel();
  }

  return (
    <form data-unsaved={dirty || undefined} className="space-y-1 rounded-md border border-border p-2" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <select aria-label="Note kind" value={kind} onChange={(e) => setKind(e.target.value as MemoryKind)} className={field}>
        {MemoryKindSchema.options.map((option) => <option key={option} value={option}>{option.replaceAll("_", " ")}</option>)}
      </select>
      <input aria-label="Note title" placeholder="Title" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} className={field} />
      <textarea aria-label="Note content" placeholder="Content" maxLength={8000} value={content} onChange={(e) => setContent(e.target.value)} className={`min-h-16 resize-y ${field}`} />
      <input aria-label="Note tags" placeholder="tags, comma separated" value={tags} onChange={(e) => setTags(e.target.value)} className={field} />
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="outline" type="button" onClick={onCancel}>Cancel</Button>
        <Button size="sm" variant="secondary" type="submit" disabled={saving || !title.trim() || !content.trim()}>
          {saving ? "Saving..." : submitLabel}
        </Button>
      </div>
    </form>
  );
}

function RepeatedProblem({ problem, onSave, onIgnore }: {
  problem: PlaybookSuggestion;
  onSave: MemoryPanelProps["onSaveProblem"];
  onIgnore: MemoryPanelProps["onIgnoreProblem"];
}) {
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);

  async function act(action: () => Promise<boolean>) {
    setBusy(true);
    await action();
    setBusy(false);
  }
  const save = (target: SavePlaybookInput["target"]) =>
    void act(() => onSave(problem.signature, { title: problem.title, content: content.trim(), target }));

  return (
    <article aria-label="Repeated problem" data-unsaved={content.trim() ? true : undefined} className="space-y-1 rounded-md border border-attention/40 bg-card p-2">
      <p className="text-attention">Repeated problem: seen in {problem.taskCount} tasks</p>
      <h3 className="break-words font-medium text-foreground">{problem.title}</h3>
      <pre aria-label="Output of the failed check" className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-md bg-secondary p-1.5 text-muted-foreground">{problem.sample}</pre>
      {/* Starts empty: the note becomes instructions for agents, and test output must not. */}
      <textarea aria-label="Note for the next tasks" placeholder="What should the next task do about this?" maxLength={4000} value={content} onChange={(e) => setContent(e.target.value)} className={`min-h-20 resize-y ${field}`} />
      {!content.trim() && <p className="text-muted-foreground">Write a note above to add it.</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => void act(() => onIgnore(problem.signature))}>Ignore</Button>
        <Button size="sm" variant="outline" type="button" disabled={busy || !content.trim()} onClick={() => save("agents")}>Add to AGENTS.md</Button>
        <Button size="sm" variant="secondary" type="button" disabled={busy || !content.trim()} onClick={() => save("notes")}>Add to Notes</Button>
      </div>
    </article>
  );
}

export function MemoryPanel({ problems, onSaveProblem, onIgnoreProblem, items, filter, onFilterChange, onAdd, onSupersede }: MemoryPanelProps) {
  const [adding, setAdding] = useState(false);
  const [supersedingId, setSupersedingId] = useState<string | null>(null);

  return (
    <section aria-label="Project notes" className="flex min-h-0 flex-col overflow-hidden">
      <div className="min-h-0 space-y-2 overflow-auto text-xs">
          {problems.map((problem) => <RepeatedProblem key={problem.signature} problem={problem} onSave={onSaveProblem} onIgnore={onIgnoreProblem} />)}
          <input type="search" aria-label="Search notes" placeholder="Search notes..." value={filter.q}
            onChange={(e) => onFilterChange({ ...filter, q: e.target.value })} className={field} />
          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-1.5 text-muted-foreground">
              <input type="checkbox" checked={filter.includeSuperseded}
                onChange={(e) => onFilterChange({ ...filter, includeSuperseded: e.target.checked })} />
              Include older versions
            </label>
            <Button size="sm" variant="outline" type="button" onClick={() => setAdding(true)}>+ Add</Button>
          </div>
          {adding && <MemoryForm submitLabel="Save" onSubmit={onAdd} onCancel={() => setAdding(false)} />}
          {items.length === 0 && <p className="text-muted-foreground">No notes yet. Saved rules and decisions appear here.</p>}
          {items.map((item) => (
            <article key={item.id} className="space-y-1 rounded-md border border-border p-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded-md bg-secondary px-1.5 py-0.5 text-foreground">{item.kind.replaceAll("_", " ")}</span>
                <span className={`rounded-md px-1.5 py-0.5 ${item.status === "active" ? "bg-ready/10 text-ready" : "bg-card text-subtle-foreground"}`}>{item.status}</span>
                {item.status === "active" && (
                  <Button size="sm" variant="ghost" type="button" onClick={() => setSupersedingId(item.id)} className="ml-auto">Update</Button>
                )}
              </div>
              <h3 className="break-words font-medium text-foreground">{item.title}</h3>
              <p className="whitespace-pre-wrap break-words text-muted-foreground">{item.content}</p>
              {item.tags.length > 0 && <p className="break-words text-subtle-foreground">{item.tags.map((tag) => `#${tag}`).join(" ")}</p>}
              {supersedingId === item.id && item.status === "active" && (
                <MemoryForm initial={item} submitLabel="Replace" onSubmit={(input) => onSupersede(item.id, input)} onCancel={() => setSupersedingId(null)} />
              )}
            </article>
          ))}
        </div>
    </section>
  );
}
