import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { X } from "lucide-react";
import { skillKey, type SkillRef, type SkillSummary, type skillBudget } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { skillScopeLabel, skillsSize } from "@/lib/copy";
import { activeSkill, matchSkills, slashQuery, takeSlash } from "@/lib/skill-input";

const LIST_ID = "skill-menu";
const optionId = (index: number) => `${LIST_ID}-${index}`;

/** The slash menu of a text box. The box keeps the focus; the menu only follows its text and caret. */
export function useSkillMenu({ box, value, skills, onPick }: {
  box: RefObject<HTMLTextAreaElement | null>;
  value: string;
  skills: SkillSummary[];
  /** The skill, and the text without the word that found it. */
  onPick: (skill: SkillSummary, rest: { text: string; caret: number }) => void;
}) {
  /** Null while the box has no focus or holds a selection. */
  const [caret, setCaret] = useState<number | null>(null);
  /** The slash whose menu was closed with Escape. */
  const [dismissed, setDismissed] = useState<number | null>(null);
  /** Where the arrow keys went in the matches of `query`. */
  const [moved, setMoved] = useState<{ query: string; index: number } | null>(null);

  const slash = caret === null ? null : slashQuery(value, caret);
  if (dismissed !== null && slash?.start !== dismissed) setDismissed(null);
  const matches = slash && slash.start !== dismissed ? matchSkills(skills, slash.query) : [];
  const open = matches.length > 0;
  // Another query starts at its best match again.
  if (moved && (!open || moved.query !== slash?.query)) setMoved(null);
  const index = slash ? activeSkill(matches, slash.query, moved?.query === slash.query ? moved.index : null) : -1;
  const highlight = (to: number) => setMoved({ query: slash?.query ?? "", index: to });

  const readCaret = () => {
    const el = box.current;
    setCaret(el && el.selectionStart === el.selectionEnd ? el.selectionStart : null);
  };
  const pick = (skill: SkillSummary) => {
    if (slash && caret !== null) onPick(skill, takeSlash(value, slash.start, caret));
  };

  /** True when the key was for the menu. */
  function onKeyDown(event: KeyboardEvent): boolean {
    if (!open || event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
    if (event.key === "ArrowDown") highlight((index + 1) % matches.length);
    else if (event.key === "ArrowUp") highlight(index > 0 ? index - 1 : matches.length - 1);
    else if (event.key === "Enter") {
      if (index < 0) return false;
      pick(matches[index]!);
    }
    else if (event.key === "Escape") setDismissed(slash!.start);
    else if (event.key === " ") {
      // A name typed in full is a choice; any other word stays text.
      const named = matches.find((skill) => skill.name === slash!.query);
      // With the caret inside a longer word, Space only splits it.
      if (!named || /^[\p{L}\p{M}\p{N}_-]/u.test(value.slice(caret!))) return false;
      pick(named);
    } else return false;
    event.preventDefault();
    return true;
  }

  return {
    open, matches, index, pick, onKeyDown,
    boxProps: {
      onSelect: readCaret,
      onFocus: readCaret,
      onBlur: () => setCaret(null),
      "aria-autocomplete": "list" as const,
      // A plain text box while there is nothing to choose from.
      ...(open && { role: "combobox", "aria-expanded": true, "aria-haspopup": "listbox" as const, "aria-controls": LIST_ID, "aria-activedescendant": index < 0 ? undefined : optionId(index) })
    }
  };
}

/** The list itself. It opens on a key press, many times a day, so it does not animate. */
export function SkillMenu({ menu, anchor }: { menu: ReturnType<typeof useSkillMenu>; anchor: RefObject<HTMLElement | null> }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [menu.index, menu.matches.length]);
  return (
    <Popover open={menu.open}>
      <PopoverAnchor virtualRef={anchor as RefObject<HTMLElement>} />
      <PopoverContent
        ref={list} id={LIST_ID} role="listbox" aria-label="Skills" side="top"
        className="max-h-[min(18rem,var(--radix-popover-content-available-height))] w-(--radix-popover-trigger-width) min-w-72 p-1 data-[state=open]:animate-none"
        // The text box keeps the focus and decides when the menu closes.
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        onMouseDown={(event) => event.preventDefault()}>
        {menu.matches.map((skill, index) => (
          <div key={skill.name} id={optionId(index)} role="option" aria-selected={index === menu.index}
            onClick={() => menu.pick(skill)}
            className="flex cursor-pointer items-baseline gap-3 rounded-md px-2.5 py-1.5 text-[13px] hover:bg-accent/50 aria-selected:bg-accent">
            <span className="max-w-1/2 shrink-0 truncate font-medium">{skill.name}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{skill.description}</span>
            <span className="shrink-0 text-xs text-subtle-foreground">{skillScopeLabel(skill.scope)}</span>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** The skills that go with the text, and how much room both take. */
export function ChosenSkills({ skills, gone, budget, problem, problemId, onRemove }: {
  skills: SkillRef[];
  /** Names that can no longer be used. */
  gone: string[];
  budget: ReturnType<typeof skillBudget>;
  problem: string | null;
  problemId: string;
  onRemove: (skill: SkillRef) => void;
}) {
  return (
    <div className="px-3 [&:has(>ul)]:pt-1">
      {skills.length > 0 && (<>
        <ul aria-label="Chosen skills" className="flex flex-wrap gap-1.5">
          {skills.map((skill) => (
            <li key={skillKey(skill)} title={skillScopeLabel(skill.scope)}
              className={`flex h-6 max-w-full items-center rounded-md border bg-secondary pl-2 text-xs ${gone.includes(skill.name) ? "border-destructive/50 text-destructive" : "border-transparent"}`}>
              <span className="truncate">{skill.name}</span>
              <Button type="button" size="icon-xs" variant="ghost" aria-label={`Remove skill ${skill.name}`} className="text-muted-foreground"
                onClick={() => onRemove(skill)}><X aria-hidden="true" /></Button>
            </li>
          ))}
        </ul>
        <p className={`text-xs tabular-nums mt-1.5 ${budget.over ? "text-destructive" : "text-subtle-foreground"}`}>{skillsSize(budget)}</p>
      </>)}
      {/* Always there, so that a screen reader hears it change. */}
      <p id={problemId} role="status" className="text-xs text-destructive not-empty:mt-1">{problem}</p>
    </div>
  );
}
