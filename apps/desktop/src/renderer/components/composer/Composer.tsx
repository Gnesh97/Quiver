import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, FolderPlus, Plus, SlidersHorizontal, Square } from "lucide-react";
import type { SkillRef, SkillSummary, skillBudget } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Hint } from "@/components/Hint";
import { boxSwapped, type ComposerMode } from "@/lib/composer";
import { canRecall, historyStep, type HistoryState } from "@/lib/composer-keys";
import { skillScopeLabel } from "@/lib/copy";
import { usableSkills } from "@/lib/skill-input";
import { cn } from "@/lib/utils";
import { FileMenu, useFileMenu } from "./FileMenu";
import { ChosenSkills, SkillMenu, useSkillMenu } from "./SkillPicker";

const MODE: Record<ComposerMode, { label: string; placeholder: string; submit: string; limit?: number }> = {
  chat: { label: "Chat message", placeholder: "Ask or type / for skills...", submit: "Send", limit: 8000 },
  chatBusy: { label: "Chat message", placeholder: "The reply is on its way...", submit: "Send", limit: 8000 },
  newTask: { label: "Task prompt", placeholder: "Describe the task...", submit: "Run" },
  guide: { label: "Note for the agent", placeholder: "Guide the agent...", submit: "Guide", limit: 4000 }
};

const VIEWS = [["chat", "Chat"], ["task", "Quick task"]] as const;

/** The one place to type, whatever the text is for. */
export function Composer({ view, onView, mode, taskId, history, value, onChange, onSubmit, canSubmit, skills, searchFiles, chosen, onAddSkill, onRemoveSkill, busyLabel, onStop, controls, options, onAttachFolder, footer, hasProject }: {
  view: "chat" | "task";
  onView: (view: "chat" | "task") => void;
  mode: ComposerMode;
  /** The selected task, whose state can change the mode by itself. */
  taskId: string | null;
  history: string[];
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  canSubmit: boolean;
  /** Everything the slash menu can offer. */
  skills: SkillSummary[];
  searchFiles: (query: string) => Promise<string[]>;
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
  onAttachFolder?: () => void;
  footer?: ReactNode;
  /** Text belongs to a project, so there is nowhere to keep it without one. */
  hasProject: boolean;
}) {
  const text = MODE[mode];
  const form = useRef<HTMLFormElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const before = useRef({ taskId, mode, value });
  const [walking, setWalking] = useState<HistoryState>({ index: null, draft: "" });
  // Further keys, Enter above all, must not land in a box the user did not choose.
  useLayoutEffect(() => {
    if (before.current.taskId !== taskId || before.current.mode !== mode) {
      setWalking({ index: null, draft: "" });
    }
    if (boxSwapped(before.current, { taskId, mode, value })) box.current?.blur();
    before.current = { taskId, mode, value };
  });
  const nextCaret = useRef<number | null>(null);
  function replaceText(result: { text: string; caret: number }) {
    setWalking({ index: null, draft: "" });
    nextCaret.current = result.caret;
    onChange(result.text);
  }
  const skillMenu = useSkillMenu({
    box, value, skills,
    onPick: (skill, rest) => {
      replaceText(rest);
      onAddSkill(skill);
    }
  });
  const fileMenu = useFileMenu({ box, value, search: searchFiles, onPick: (_path, result) => replaceText(result) });
  const boxProps = {
    ...fileMenu.boxProps,
    ...skillMenu.boxProps,
    onSelect: () => { skillMenu.boxProps.onSelect(); fileMenu.boxProps.onSelect(); },
    onFocus: () => { skillMenu.boxProps.onFocus(); fileMenu.boxProps.onFocus(); },
    onBlur: () => { skillMenu.boxProps.onBlur(); fileMenu.boxProps.onBlur(); }
  };
  // React puts the caret at the end when the text changes under it.
  useLayoutEffect(() => {
    if (nextCaret.current !== null && box.current) {
      box.current.setSelectionRange(nextCaret.current, nextCaret.current);
      if (box.current === document.activeElement) boxProps.onSelect();
    }
    nextCaret.current = null;
  });

  const [skillPickerOpen, setSkillPickerOpen] = useState(false);
  const restoreBoxFocus = useRef(false);
  const availableSkills = usableSkills(skills);
  const problemId = useId();
  return (
    <div className="@container flex min-w-0 shrink-0 flex-col gap-0.5">
      <form
        ref={form}
        className="rounded-2xl border border-white/[0.10] bg-(--bg-glass) backdrop-blur-md surface-highlight shadow-[0_8px_24px_rgba(0,0,0,0.35)] [&]:[box-shadow:var(--highlight-top),var(--tw-shadow)] focus-within:border-white/[0.18]"
        onSubmit={(event) => { event.preventDefault(); if (canSubmit) onSubmit(); }}>
        <ChosenSkills skills={chosen.refs} gone={chosen.gone} budget={chosen.budget} problem={chosen.problem} problemId={problemId}
          onRemove={(skill) => { onRemoveSkill(skill); box.current?.focus(); }} />
        <div className="flex min-h-11 items-center gap-1.5 px-2 py-1.5 @max-[28rem]:flex-wrap">
          <Popover open={skillPickerOpen} onOpenChange={setSkillPickerOpen}>
            <PopoverTrigger asChild>
              <Button type="button" size="icon-xs" variant="ghost" aria-label="Add skill or folder"
                disabled={!hasProject}>
                <Plus className="size-4" aria-hidden="true" />
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" sideOffset={8} aria-label="Add skill or folder"
              className="composer-pop max-h-[min(16rem,var(--radix-popover-content-available-height))] w-72 max-w-(--radix-popover-content-available-width) p-1"
              onCloseAutoFocus={(event) => {
                if (!restoreBoxFocus.current) return;
                restoreBoxFocus.current = false;
                event.preventDefault();
                box.current?.focus();
              }}>
              {onAttachFolder && (
                <div className="mb-1 border-b border-white/[0.10] pb-1">
                  <Button type="button" size="sm" variant="ghost" className="w-full justify-start"
                    onClick={() => {
                      setSkillPickerOpen(false);
                      onAttachFolder();
                    }}>
                    <FolderPlus aria-hidden="true" /> Attach folder
                  </Button>
                </div>
              )}
              <h2 className="px-2.5 py-1 text-xs font-medium text-muted-foreground">Add skill <span aria-hidden="true">/</span></h2>
              {availableSkills.length === 0 && <p className="px-2.5 py-1.5 text-xs text-subtle-foreground">No skills available</p>}
              {availableSkills.map((skill) => (
                <button key={`${skill.scope}:${skill.name}`} type="button"
                  onClick={() => {
                    onAddSkill({ scope: skill.scope, name: skill.name });
                    restoreBoxFocus.current = true;
                    setSkillPickerOpen(false);
                  }}
                  className="flex w-full items-baseline gap-2 rounded-md px-2.5 py-1.5 q-press text-left text-[13px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
                  <span className="max-w-1/2 shrink-0 truncate font-medium">{skill.name}</span>
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{skill.description}</span>
                  <span className="shrink-0 text-xs text-subtle-foreground">{skillScopeLabel(skill.scope)}</span>
                </button>
              ))}
            </PopoverContent>
          </Popover>
          <div role="group" aria-label="What to do with the text" className="flex shrink-0 rounded-full bg-background/60 p-0.5">
            {VIEWS.map(([id, label]) => (
              <button key={id} type="button" aria-pressed={view === id} onClick={() => onView(id)}
                className={cn("h-6 rounded-full px-1.5 text-xs font-medium whitespace-nowrap text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
                  "q-press", view === id && "bg-secondary text-foreground")}>
                {label}
              </button>
            ))}
          </div>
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
            {...boxProps}
            onChange={(event) => {
              setWalking({ index: null, draft: "" });
              onChange(event.target.value);
            }}
            onKeyDown={(event) => {
              if (skillMenu.onKeyDown(event) || fileMenu.onKeyDown(event)) return;
              if (event.shiftKey || event.nativeEvent.isComposing) return;
              if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                if (event.ctrlKey || event.altKey || event.metaKey) return;
                const up = event.key === "ArrowUp";
                const { selectionStart, selectionEnd, scrollHeight } = event.currentTarget;
                const oneRow = scrollHeight < 2 * parseFloat(getComputedStyle(event.currentTarget).lineHeight);
                if (!canRecall(up ? "up" : "down", { selectionStart, selectionEnd, length: value.length, oneRow })) return;
                const step = historyStep(history, walking, up ? "up" : "down", value);
                if (!step) return;
                event.preventDefault();
                nextCaret.current = step.text.length;
                setWalking(step.state);
                onChange(step.text);
                return;
              }
              if (event.key !== "Enter") return;
              event.preventDefault();
              if (canSubmit) onSubmit();
            }}
            className="field-sizing-content max-h-44 min-w-0 flex-1 basis-28 resize-none bg-transparent py-1 text-sm leading-6 placeholder-shown:truncate placeholder:text-subtle-foreground focus:outline-none"
          />
          {controls && <div className="flex min-w-0 max-w-[45%] items-center gap-1.5 @max-[28rem]:max-w-full">{controls}</div>}
          {options != null && (
            <Popover>
              <PopoverTrigger asChild>
                <Button type="button" size="icon-xs" variant="ghost" aria-label="Options" title="Options">
                  <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                </Button>
              </PopoverTrigger>
              <PopoverContent side="top" align="end" sideOffset={8}
                className="composer-pop flex w-72 max-w-(--radix-popover-content-available-width) flex-col gap-2.5 border-white/[0.10] bg-(--bg-glass) p-3 backdrop-blur-md surface-highlight">
                {options}
              </PopoverContent>
            </Popover>
          )}
          <div className="ml-auto flex h-8 shrink-0 items-center gap-1.5">
            {onStop && <Button type="button" size="sm" variant="destructive" onClick={onStop}><Square aria-hidden="true" />Stop</Button>}
            {mode !== "chatBusy" && (
              <Hint label={text.submit} shortcut="Enter">
                <Button type="submit" size={busyLabel ? "sm" : "icon"} disabled={!canSubmit}
                  aria-label={busyLabel ?? text.submit} className="rounded-full">
                  {busyLabel}<ArrowUp aria-hidden="true" />
                </Button>
              </Hint>
            )}
          </div>
        </div>
      </form>
      {footer}
      <SkillMenu menu={skillMenu} anchor={form} />
      <FileMenu menu={fileMenu} anchor={form} />
    </div>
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
