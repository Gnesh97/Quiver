import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, Plus, SlidersHorizontal, Square } from "lucide-react";
import type { SkillRef, SkillSummary, skillBudget } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Hint } from "@/components/Hint";
import { boxSwapped, type ComposerMode } from "@/lib/composer";
import { skillScopeLabel } from "@/lib/copy";
import { usableSkills } from "@/lib/skill-input";
import { cn } from "@/lib/utils";
import { ChosenSkills, SkillMenu, useSkillMenu } from "./SkillPicker";

const MODE: Record<ComposerMode, { label: string; placeholder: string; submit: string; limit?: number }> = {
  chat: { label: "Chat message", placeholder: "Ask anything about this project, or type / to add a skill...", submit: "Send", limit: 8000 },
  chatBusy: { label: "Chat message", placeholder: "The reply is on its way...", submit: "Send", limit: 8000 },
  newTask: { label: "Task prompt", placeholder: "Describe the task, or type / to add a skill...", submit: "Run" },
  guide: { label: "Note for the agent", placeholder: "Guide the agent, or type / to add a skill...", submit: "Guide", limit: 4000 }
};

const VIEWS = [["chat", "Chat"], ["task", "Quick task"]] as const;

/** The one place to type, whatever the text is for. */
export function Composer({ view, onView, mode, taskId, value, onChange, onSubmit, canSubmit, skills, chosen, onAddSkill, onRemoveSkill, busyLabel, onStop, controls, options, hasProject }: {
  view: "chat" | "task";
  onView: (view: "chat" | "task") => void;
  mode: ComposerMode;
  /** The selected task, whose state can change the mode by itself. */
  taskId: string | null;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  canSubmit: boolean;
  /** Everything the slash menu can offer. */
  skills: SkillSummary[];
  /** The skills that go with this text. */
  chosen: { refs: SkillRef[]; gone: string[]; budget: ReturnType<typeof skillBudget>; problem: string | null };
  onAddSkill: (skill: SkillRef) => void;
  onRemoveSkill: (skill: SkillRef) => void;
  /** Replaces the button text while the request is in flight. */
  busyLabel: string | null;
  /** Present while there is something to stop. */
  onStop?: () => void;
  controls?: ReactNode;
  options?: ReactNode;
  /** Text belongs to a project, so there is nowhere to keep it without one. */
  hasProject: boolean;
}) {
  const text = MODE[mode];
  const form = useRef<HTMLFormElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const before = useRef({ taskId, mode, value });
  // Further keys, Enter above all, must not land in a box the user did not choose.
  useLayoutEffect(() => {
    if (boxSwapped(before.current, { taskId, mode, value })) box.current?.blur();
    before.current = { taskId, mode, value };
  });
  const nextCaret = useRef<number | null>(null);
  const menu = useSkillMenu({
    box, value, skills,
    onPick: (skill, rest) => {
      nextCaret.current = rest.caret;
      onChange(rest.text);
      onAddSkill(skill);
    }
  });
  // React puts the caret at the end when the text changes under it.
  useLayoutEffect(() => {
    if (nextCaret.current !== null && box.current) {
      box.current.setSelectionRange(nextCaret.current, nextCaret.current);
      if (box.current === document.activeElement) menu.boxProps.onSelect();
    }
    nextCaret.current = null;
  });

  const [skillPickerOpen, setSkillPickerOpen] = useState(false);
  const availableSkills = usableSkills(skills);
  const problemId = useId();
  return (
    <form
      ref={form}
      className="shrink-0 rounded-2xl border border-white/[0.10] bg-(--bg-glass) backdrop-blur-md surface-highlight shadow-[0_8px_24px_rgba(0,0,0,0.35)] transition-[border-color,box-shadow] duration-120 ease-out focus-within:border-white/[0.18]"
      onSubmit={(event) => { event.preventDefault(); if (canSubmit) onSubmit(); }}>
      <ChosenSkills skills={chosen.refs} gone={chosen.gone} budget={chosen.budget} problem={chosen.problem} problemId={problemId}
        onRemove={(skill) => { onRemoveSkill(skill); box.current?.focus(); }} />
      <div className="flex min-h-11 flex-wrap items-end gap-1.5 px-2 py-1.5">
        <Popover open={skillPickerOpen} onOpenChange={setSkillPickerOpen}>
          <PopoverTrigger asChild>
            <Button type="button" size="icon-xs" variant="ghost" aria-label="Add skill" className="mb-1 shrink-0 active:scale-[0.98]"
              disabled={!hasProject || availableSkills.length === 0}>
              <Plus className="size-4" aria-hidden="true" />
            </Button>
          </PopoverTrigger>
          <PopoverContent side="top" align="start" sideOffset={8} aria-label="Add skill"
            className="max-h-[min(16rem,var(--radix-popover-content-available-height))] w-72 overflow-y-auto p-1">
            {availableSkills.map((skill) => (
              <button key={`${skill.scope}:${skill.name}`} type="button"
                onClick={() => {
                  onAddSkill({ scope: skill.scope, name: skill.name });
                  setSkillPickerOpen(false);
                  box.current?.focus();
                }}
                className="flex w-full items-baseline gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors duration-120 ease-out hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
                <span className="max-w-1/2 shrink-0 truncate font-medium">{skill.name}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{skill.description}</span>
                <span className="shrink-0 text-xs text-subtle-foreground">{skillScopeLabel(skill.scope)}</span>
              </button>
            ))}
          </PopoverContent>
        </Popover>
        <textarea
          ref={box}
          data-composer
          aria-label={text.label}
          placeholder={hasProject ? text.placeholder : "Add a project first"}
          disabled={!hasProject}
          rows={1}
          maxLength={text.limit}
          value={value}
          aria-describedby={chosen.problem ? problemId : undefined}
          aria-invalid={chosen.problem ? true : undefined}
          {...menu.boxProps}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (menu.onKeyDown(event)) return;
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (canSubmit) onSubmit();
          }}
          className="field-sizing-content max-h-44 min-w-28 flex-1 basis-28 resize-none bg-transparent py-1 text-sm leading-6 placeholder:text-subtle-foreground focus:outline-none"
        />
        <div role="group" aria-label="What to do with the text" className="mb-0.5 flex shrink-0 rounded-lg bg-background/60 p-0.5">
          {VIEWS.map(([id, label]) => (
            <button key={id} type="button" aria-pressed={view === id} onClick={() => onView(id)}
              className={cn("h-6 rounded-md px-1.5 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors duration-120 ease-out hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
                view === id && "bg-secondary text-foreground")}>
              {label}
            </button>
          ))}
        </div>
        {options != null && (
          <Popover>
            <PopoverTrigger asChild>
              <Button type="button" size="icon-xs" variant="ghost" aria-label="Options" title="Options" className="mb-1 active:scale-[0.98]">
                <SlidersHorizontal className="size-3.5" aria-hidden="true" />
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" align="end" sideOffset={8}
              className="flex w-72 flex-col gap-2.5 border-white/[0.10] bg-(--bg-glass) p-3 backdrop-blur-md surface-highlight">
              {options}
            </PopoverContent>
          </Popover>
        )}
        <div className="flex h-8 items-center gap-1.5">
          {onStop && <Button type="button" size="sm" variant="destructive" onClick={onStop}><Square aria-hidden="true" />Stop</Button>}
          {mode !== "chatBusy" && (
            <Hint label={text.submit} shortcut="Enter">
              <Button type="submit" size={busyLabel ? "sm" : "icon"} disabled={!canSubmit}
                aria-label={busyLabel ?? text.submit} className="rounded-full active:scale-[0.98]">
                {busyLabel}<ArrowUp aria-hidden="true" />
              </Button>
            </Hint>
          )}
        </div>
      </div>
      {controls && <div className="flex flex-wrap items-center gap-2 px-2 pb-2">{controls}</div>}
      <SkillMenu menu={menu} anchor={form} />
    </form>
  );
}

/** A compact select for the composer's toolbar. */
export function ComposerSelect({ label, value, onChange, disabled, children }: {
  label: string; value: string; onChange: (value: string) => void; disabled?: boolean; children: ReactNode;
}) {
  return (
    <select aria-label={label} title={label} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}
      className="h-7 max-w-44 rounded-md border bg-card px-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50">
      {children}
    </select>
  );
}
