import { useState } from "react";
import { MemoryKindSchema } from "@acp/shared";
import type { CreateMemoryInput, MemoryItem, MemoryKind } from "@acp/shared";

export interface MemoryFilter {
  q: string;
  includeSuperseded: boolean;
}

interface MemoryPanelProps {
  items: MemoryItem[];
  filter: MemoryFilter;
  onFilterChange: (filter: MemoryFilter) => void;
  onAdd: (input: CreateMemoryInput) => Promise<boolean>;
  onSupersede: (id: string, input: CreateMemoryInput) => Promise<boolean>;
}

const fieldClass = "w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1";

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
    <form className="space-y-1 rounded border border-zinc-700 p-2" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <select aria-label="Note kind" value={kind} onChange={(e) => setKind(e.target.value as MemoryKind)} className={fieldClass}>
        {MemoryKindSchema.options.map((option) => <option key={option} value={option}>{option.replaceAll("_", " ")}</option>)}
      </select>
      <input aria-label="Note title" placeholder="Title" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} className={fieldClass} />
      <textarea aria-label="Note content" placeholder="Content" maxLength={8000} value={content} onChange={(e) => setContent(e.target.value)} className={`min-h-16 resize-y ${fieldClass}`} />
      <input aria-label="Note tags" placeholder="tags, comma separated" value={tags} onChange={(e) => setTags(e.target.value)} className={fieldClass} />
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="rounded border border-zinc-700 px-2 py-1 hover:bg-zinc-800">Cancel</button>
        <button type="submit" disabled={saving || !title.trim() || !content.trim()}
          className="rounded border border-cyan-700 bg-cyan-950 px-2 py-1 text-cyan-100 disabled:opacity-40">
          {saving ? "Saving..." : submitLabel}
        </button>
      </div>
    </form>
  );
}

export function MemoryPanel({ items, filter, onFilterChange, onAdd, onSupersede }: MemoryPanelProps) {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [supersedingId, setSupersedingId] = useState<string | null>(null);

  return (
    <section aria-label="Project notes" className="flex max-h-[40%] shrink-0 flex-col overflow-hidden rounded border border-zinc-800">
      <button type="button" aria-expanded={open} onClick={() => setOpen((prev) => !prev)}
        className="flex shrink-0 items-center justify-between px-3 py-2 text-xs font-medium text-zinc-400 hover:bg-zinc-900">
        <span>Project notes ({items.length})</span>
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="min-h-0 space-y-2 overflow-auto border-t border-zinc-800 p-3 text-xs">
          <input type="search" aria-label="Search notes" placeholder="Search notes..." value={filter.q}
            onChange={(e) => onFilterChange({ ...filter, q: e.target.value })} className={fieldClass} />
          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-1.5 text-zinc-400">
              <input type="checkbox" checked={filter.includeSuperseded}
                onChange={(e) => onFilterChange({ ...filter, includeSuperseded: e.target.checked })} />
              Include older versions
            </label>
            <button type="button" onClick={() => setAdding(true)} className="rounded border border-zinc-700 px-2 py-1 hover:bg-zinc-800">+ Add</button>
          </div>
          {adding && <MemoryForm submitLabel="Save" onSubmit={onAdd} onCancel={() => setAdding(false)} />}
          {items.length === 0 && <p className="text-zinc-400">No notes yet. Saved rules and decisions appear here.</p>}
          {items.map((item) => (
            <article key={item.id} className="space-y-1 rounded border border-zinc-800 p-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">{item.kind.replaceAll("_", " ")}</span>
                <span className={`rounded px-1.5 py-0.5 ${item.status === "active" ? "bg-emerald-950 text-emerald-200" : "bg-zinc-900 text-zinc-500"}`}>{item.status}</span>
                {item.status === "active" && (
                  <button type="button" onClick={() => setSupersedingId(item.id)} className="ml-auto text-cyan-300 hover:text-cyan-100">Update</button>
                )}
              </div>
              <h3 className="break-words font-medium text-zinc-200">{item.title}</h3>
              <p className="whitespace-pre-wrap break-words text-zinc-400">{item.content}</p>
              {item.tags.length > 0 && <p className="break-words text-zinc-500">{item.tags.map((tag) => `#${tag}`).join(" ")}</p>}
              {supersedingId === item.id && item.status === "active" && (
                <MemoryForm initial={item} submitLabel="Replace" onSubmit={(input) => onSupersede(item.id, input)} onCancel={() => setSupersedingId(null)} />
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
