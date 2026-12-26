import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { ArrowUp, Square } from "lucide-react";
import type { SkillRef, SkillSummary, skillBudget } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/Hint";
import { boxSwapped, type ComposerMode } from "@/lib/composer";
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
export function Composer({ view, onView, mode, taskId, value, onChange, onSubmit, canSubmit, skills, chosen, onAddSkill, onRemoveSkill, busyLabel, onStop, controls, hasProject }: {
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
    if (nextCaret.current !== null) box.current?.setSelectionRange(nextCaret.current, nextCaret.current);
    nextCaret.current = null;
  });
  const problemId = useId();
  return (
    <form
      ref={form}
      className="shrink-0 rounded-xl border bg-card transition-[border-color,box-shadow] duration-150 ease-out focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30"
      onSubmit={(event) => { event.preventDefault(); if (canSubmit) onSubmit(); }}>
      <textarea
        ref={box}
        data-composer
        aria-label={text.label}
        placeholder={hasProject ? text.placeholder : "Add a project first"}
        disabled={!hasProject}
        rows={2}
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
        className="field-sizing-content block max-h-48 w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-sm leading-6 placeholder:text-subtle-foreground focus:outline-none"
      />
      <ChosenSkills skills={chosen.refs} gone={chosen.gone} budget={chosen.budget} problem={chosen.problem} problemId={problemId}
        onRemove={(skill) => { onRemoveSkill(skill); box.current?.focus(); }} />
      <div className="flex flex-wrap items-center gap-2 p-2">
        <div role="group" aria-label="What to do with the text" className="flex rounded-lg bg-background p-0.5">
          {VIEWS.map(([id, label]) => (
            <button key={id} type="button" aria-pressed={view === id} onClick={() => onView(id)}
              className={cn("h-6 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
                view === id && "bg-secondary text-foreground")}>
              {label}
            </button>
          ))}
        </div>
        {controls}
        <div className="ml-auto flex gap-2">
          {onStop && <Button type="button" size="sm" variant="destructive" onClick={onStop}><Square aria-hidden="true" />Stop</Button>}
          {mode !== "chatBusy" && (
            <Hint label={text.submit} shortcut="Enter">
              <Button type="submit" size="sm" disabled={!canSubmit}>{busyLabel ?? text.submit}<ArrowUp aria-hidden="true" /></Button>
            </Hint>
          )}
        </div>
      </div>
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
