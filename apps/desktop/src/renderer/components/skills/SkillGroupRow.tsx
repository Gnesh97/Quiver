import { useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { SkillSummary } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { type CliChoice, type CliEntry, type SkillTag } from "@/lib/skills";
import { groupTags, itemTags, type SkillGroup, type SkillItem } from "@/lib/skills-view";
import { cn } from "@/lib/utils";
import { CliSkillRow } from "./CliSkillRow";
import { RowLayout, SkillRow } from "./SkillRow";

interface Actions {
  onOpen: (skill: SkillSummary, editable: boolean) => void;
  /** These resolve to what went wrong, or null. */
  onToggle: (skill: SkillSummary, enabled: boolean) => Promise<string | null>;
  onDelete: (skill: SkillSummary) => Promise<string | null>;
  onChoose: (entries: CliEntry[], choice: CliChoice) => Promise<string | null>;
  onUndo: (entry: CliEntry) => Promise<string | null>;
}

/** All skills of one name. The list item stays when a move turns one kind of row into another. */
export function SkillGroupRow({ group, ...actions }: { group: SkillGroup } & Actions) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLLIElement>(null);
  const single = group.items.length === 1;

  // A move takes away the button that was pressed; the focus stays in the row and the view stays put.
  async function keepFocus(action: Promise<string | null>) {
    const problem = await action;
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) ref.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    });
    return problem;
  }

  const rows = group.items.map((item) => (
    <Item key={item.id} item={item} tags={single ? groupTags(group) : itemTags(item)} {...actions}
      onChoose={(entries, choice) => keepFocus(actions.onChoose(entries, choice))}
      onUndo={(entry) => keepFocus(actions.onUndo(entry))} />
  ));

  return (
    <li ref={ref}>
      {single ? rows : (<>
        <RowLayout name={group.name} tags={groupTags(group)} description={group.description} problem={null}>
          <Button type="button" size="xs" variant="ghost" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} the copies of ${group.name}`}
            onClick={() => setOpen(!open)}>
            {open ? "Hide" : "Show"}<ChevronDown aria-hidden="true" data-icon="inline-end" className={cn("q-chevron", open && "rotate-180")} />
          </Button>
        </RowLayout>
        <ul data-open={open} inert={!open} className="q-disclosure-content ml-3 flex flex-col divide-y border-t border-l">
          {rows.map((row) => <li key={row.key}>{row}</li>)}
        </ul>
      </>)}
    </li>
  );
}

function Item({ item, tags, onOpen, onToggle, onDelete, onChoose, onUndo }: { item: SkillItem; tags: SkillTag[] } & Actions) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  if (item.kind === "found") {
    const { entry, copies, moveBlocked } = item;
    return (
      <CliSkillRow entry={{ ...entry, tags }} moveBlocked={moveBlocked}
        onOpen={() => { if (entry.skill) onOpen(entry.skill, false); }}
        onChoose={(choice) => onChoose(choice === "move" ? [entry] : [entry, ...copies.filter(({ cli }) => cli.choice !== choice)], choice)}
        onUndo={() => onUndo(entry)}
        onToggle={(enabled) => entry.skill ? onToggle(entry.skill, enabled) : Promise.resolve(null)} />
    );
  }

  const { entry, moved, kept } = item;
  // One switch for the name: a kept copy has a switch of its own in the service, and one call covers all of them.
  async function toggle(enabled: boolean) {
    const problem = await onToggle(entry.skill, enabled);
    return problem ?? (kept[0] ? onToggle(kept[0], enabled) : null);
  }
  return (
    <SkillRow entry={{ ...entry, tags }} problem={failure}
      actions={moved.map((move) => (
        <Button key={move.cli.realPath} type="button" size="xs" variant="ghost" title={move.cli.path} disabled={busy}
          aria-label={`Undo move of ${move.cli.name}`}
          onClick={() => {
            setBusy(true);
            void onUndo(move).then((problem) => { setFailure(problem); setBusy(false); });
          }}>
          {busy ? "Moving back..." : "Undo move"}
        </Button>
      ))}
      onOpen={() => onOpen(entry.skill, entry.editable)} onToggle={toggle} onDelete={() => onDelete(entry.skill)} />
  );
}
