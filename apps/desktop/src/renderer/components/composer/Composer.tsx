import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { ArrowUp, FolderPlus, Plus, SlidersHorizontal, Square } from "lucide-react";
import { toast } from "sonner";
import type { SkillRef, SkillSummary, skillBudget } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { AttachmentCards } from "@/components/AttachmentCards";
import { Hint } from "@/components/Hint";
import { joinDraft, splitDraft, transferKind } from "@/lib/attachments";
import { boxSwapped, type ComposerMode } from "@/lib/composer";
import { canRecall, historyStep, type HistoryState } from "@/lib/composer-keys";
import { attachmentFailureText, skillScopeLabel } from "@/lib/copy";
import { draftPieces, type DraftPiece } from "@/lib/mention";
import { usableSkills } from "@/lib/skill-input";
import { cn } from "@/lib/utils";
import { FileMenu, useFileMenu } from "./FileMenu";
import { ChosenSkills, SkillMenu, useSkillMenu } from "./SkillPicker";

const MODE: Record<ComposerMode, { label: string; placeholder: string; submit: string; limit?: number }> = {
  chat: { label: "Chat message", placeholder: "Ask or type / for skills...", submit: "Send", limit: 8000 },
  chatBusy: { label: "Chat message", placeholder: "The reply is on its way...", submit: "Send", limit: 8000 },
  newTask: { label: "Task prompt", placeholder: "Describe the task...", submit: "Run" },
  guide: { label: "Note for the agent", placeholder: "Steer this worker...", submit: "Send", limit: 4000 }
};

// Opaque backgrounds: these lie over the box's own text and replace how it looks. No padding, it would move the text.
const PIECE_STYLE: Record<DraftPiece["kind"], string | undefined> = {
  text: undefined,
  mention: "rounded bg-mention-surface text-mention",
  // A bar where the ">" stands.
  "quote-mark": "bg-[linear-gradient(to_right,var(--color-mention)_3px,var(--color-mention-surface)_3px)] text-transparent",
  quote: "bg-mention-surface text-muted-foreground"
};

const VIEWS = [["chat", "Chat"], ["task", "Quick task"]] as const;

/** The one place to type, whatever the text is for. */
export function Composer({ view, onView, mode, taskId, draftId, workspaceId, history, value, onChange, onSubmit, canSubmit, skills, searchFiles, chosen, onAddSkill, onRemoveSkill, busyLabel, onStop, controls, options, onAttachFolder, onAttachFiles, footer, hasProject }: {
  view: "chat" | "task";
  onView: (view: "chat" | "task") => void;
  mode: ComposerMode;
  /** The selected task, whose state can change the mode by itself. */
  taskId: string | null;
  draftId: string;
  workspaceId: string;
  history: string[];
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  canSubmit: boolean;
  /** Everything the slash menu can offer. */
  skills?: SkillSummary[];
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
  onAttachFiles?: (files: readonly File[]) => Promise<{ refs: string[]; rejected: number; outsideFolder: boolean }>;
  footer?: ReactNode;
  /** Text belongs to a project, so there is nowhere to keep it without one. */
  hasProject: boolean;
}) {
  const text = MODE[mode];
  const form = useRef<HTMLFormElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const before = useRef({ taskId, draftId, mode, value });
  const [walking, setWalking] = useState<HistoryState>({ index: null, draft: "" });
  const [pendingAttachments, setPendingAttachments] = useState(0);
  // Where the "Drop to attach" sheet goes while files are over the chat.
  const [dropArea, setDropArea] = useState<DOMRect | null>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const { text: typed, refs: attached } = splitDraft(value);
  const pieces = draftPieces(typed);
  const readyToSubmit = canSubmit && pendingAttachments === 0;
  // Further keys, Enter above all, must not land in a box the user did not choose.
  useLayoutEffect(() => {
    if (before.current.taskId !== taskId || before.current.mode !== mode) {
      setWalking({ index: null, draft: "" });
    }
    if (boxSwapped(before.current, { taskId, mode, value })) box.current?.blur();
    before.current = { taskId, draftId, mode, value };
  });
  const nextCaret = useRef<number | null>(null);
  function replaceText(result: { text: string; caret: number }) {
    setWalking({ index: null, draft: "" });
    nextCaret.current = result.caret;
    onChange(result.text);
  }

  async function attachTransfer(data: DataTransfer, event: { preventDefault: () => void }) {
    const textarea = box.current;
    if (!onAttachFiles || !textarea) return;
    const files = Array.from(data.files);
    if (transferKind({ types: data.types, files }) !== "files") return;
    event.preventDefault();
    textarea.focus();
    setPendingAttachments((count) => count + 1);
    try {
      const { refs, rejected, outsideFolder } = await onAttachFiles(files);
      if (box.current !== textarea || before.current.draftId !== draftId) return;
      // The draft as it is now: another upload may have finished meanwhile.
      const now = splitDraft(before.current.value);
      let failure = rejected ? attachmentFailureText(rejected, outsideFolder) : "";
      if (refs.length) {
        const result = { text: joinDraft(now.text, [...now.refs, ...refs]), caret: textarea.selectionStart };
        if (text.limit !== undefined && result.text.length > text.limit) {
          failure = ["These attachments would make the message too long.", failure].filter(Boolean).join(" ");
        } else {
          // A second upload can finish before React would otherwise commit the first insertion.
          flushSync(() => replaceText(result));
        }
      }
      if (failure) toast.error(failure);
    } catch {
      if (box.current === textarea && before.current.draftId === draftId) toast.error(attachmentFailureText(files.length));
    } finally {
      setPendingAttachments((count) => count - 1);
    }
  }
  // A drop anywhere on the chat attaches, not only one on the box.
  const drop = useRef(attachTransfer);
  drop.current = attachTransfer;
  const canAttach = Boolean(onAttachFiles);
  useEffect(() => {
    const region = form.current?.closest("main") ?? form.current;
    if (!region || !canAttach) return;
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") === true;
    const enter = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      setDropArea(region.getBoundingClientRect());
    };
    const over = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer!.dropEffect = "copy";
    };
    // Where the pointer went says whether it left; counting enters goes wrong when the feed redraws under it.
    const leave = (event: DragEvent) => {
      if (!(event.relatedTarget instanceof Node && region.contains(event.relatedTarget))) setDropArea(null);
    };
    const dropped = (event: DragEvent) => {
      setDropArea(null);
      if (event.dataTransfer) void drop.current(event.dataTransfer, event);
    };
    const listeners = [["dragenter", enter], ["dragover", over], ["dragleave", leave], ["drop", dropped]] as const;
    for (const [type, listener] of listeners) region.addEventListener(type, listener as EventListener);
    return () => {
      for (const [type, listener] of listeners) region.removeEventListener(type, listener as EventListener);
      setDropArea(null);
    };
  }, [canAttach]);

  /** The coloured mentions lie over the box, so they must wrap and scroll as it does. */
  function alignMirror() {
    if (!mirror.current || !box.current) return;
    mirror.current.style.width = `${box.current.clientWidth}px`;
    mirror.current.scrollTop = box.current.scrollTop;
  }
  useLayoutEffect(alignMirror);

  const skillMenu = useSkillMenu({
    box, value: typed, skills: skills ?? [],
    onPick: (skill, rest) => {
      replaceText({ ...rest, text: joinDraft(rest.text, attached) });
      onAddSkill(skill);
    }
  });
  const fileMenu = useFileMenu({ box, value: typed, search: searchFiles,
    onPick: (_path, result) => replaceText({ ...result, text: joinDraft(result.text, attached) }) });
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
  const availableSkills = usableSkills(skills ?? []);
  const addLabel = skills ? "Add skill or folder" : "Attach folder";
  const problemId = useId();
  return (
    <div className="@container flex min-w-0 shrink-0 flex-col gap-0.5">
      <form
        ref={form}
        className="relative rounded-2xl border border-white/[0.10] bg-(--bg-glass) backdrop-blur-md surface-highlight shadow-[0_8px_24px_rgba(0,0,0,0.35)] [&]:[box-shadow:var(--highlight-top),var(--tw-shadow)] focus-within:border-white/[0.18]"
        onSubmit={(event) => { event.preventDefault(); if (readyToSubmit) onSubmit(); }}>
        <ChosenSkills skills={chosen.refs} gone={chosen.gone} budget={chosen.budget} problem={chosen.problem} problemId={problemId}
          onRemove={(skill) => { onRemoveSkill(skill); box.current?.focus(); }} />
        {attached.length > 0 && (
          <div className="px-2.5 pt-2.5">
            <AttachmentCards workspaceId={workspaceId} refs={attached} onRemove={(ref) => {
              onChange(joinDraft(typed, attached.filter((other) => other !== ref)));
              box.current?.focus();
            }} />
          </div>
        )}
        <div className="flex min-h-11 items-center gap-1.5 px-2 py-1.5 @max-[28rem]:flex-wrap">
          <Popover open={skillPickerOpen} onOpenChange={setSkillPickerOpen}>
            <PopoverTrigger asChild>
              <Button type="button" size="icon-xs" variant="ghost" aria-label={addLabel}
                disabled={!hasProject}>
                <Plus className="size-4" aria-hidden="true" />
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" sideOffset={8} aria-label={addLabel}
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
              {skills && <h2 className="px-2.5 py-1 text-xs font-medium text-muted-foreground">Add skill <span aria-hidden="true">/</span></h2>}
              {skills && availableSkills.length === 0 && <p className="px-2.5 py-1.5 text-xs text-subtle-foreground">No skills available</p>}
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
          <div className="relative flex min-w-0 flex-1 basis-28">
          <textarea
            ref={box}
            data-composer
            aria-label={text.label}
            placeholder={hasProject ? text.placeholder : "Add a project first"}
            disabled={!hasProject}
            rows={1}
            maxLength={text.limit && text.limit - (value.length - typed.length)}
            value={typed}
            onScroll={alignMirror}
            aria-describedby={chosen.problem ? problemId : undefined}
            aria-invalid={chosen.problem ? true : undefined}
            {...boxProps}
            onPaste={(event) => void attachTransfer(event.clipboardData, event)}
            onChange={(event) => {
              setWalking({ index: null, draft: "" });
              onChange(joinDraft(event.target.value, attached));
            }}
            onKeyDown={(event) => {
              if (skillMenu.onKeyDown(event) || fileMenu.onKeyDown(event)) return;
              if (event.shiftKey || event.nativeEvent.isComposing) return;
              if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                if (event.ctrlKey || event.altKey || event.metaKey) return;
                const up = event.key === "ArrowUp";
                const { selectionStart, selectionEnd, scrollHeight } = event.currentTarget;
                const oneRow = scrollHeight < 2 * parseFloat(getComputedStyle(event.currentTarget).lineHeight);
                if (!canRecall(up ? "up" : "down", { selectionStart, selectionEnd, length: typed.length, oneRow })) return;
                const step = historyStep(history, walking, up ? "up" : "down", value);
                if (!step) return;
                event.preventDefault();
                nextCaret.current = splitDraft(step.text).text.length;
                setWalking(step.state);
                onChange(step.text);
                return;
              }
              if (event.key !== "Enter") return;
              event.preventDefault();
              if (readyToSubmit) onSubmit();
            }}
            className="field-sizing-content max-h-44 w-full min-w-0 resize-none bg-transparent py-1 text-sm leading-6 placeholder-shown:truncate placeholder:text-subtle-foreground focus:outline-none"
          />
          {pieces.some((piece) => piece.kind !== "text") && (
            <div ref={mirror} aria-hidden="true" data-marks
              className="pointer-events-none absolute top-0 left-0 h-full overflow-hidden py-1 text-sm leading-6 break-words whitespace-pre-wrap text-transparent">
              {pieces.map((piece, index) => piece.kind === "text"
                ? piece.value
                : <span key={index} className={PIECE_STYLE[piece.kind]}>{piece.value}</span>)}
            </div>
          )}
          </div>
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
                <Button type="submit" size={busyLabel ? "sm" : "icon"} disabled={!readyToSubmit}
                  aria-label={busyLabel ?? text.submit} className="rounded-full">
                  {busyLabel}<ArrowUp aria-hidden="true" />
                </Button>
              </Hint>
            )}
          </div>
        </div>
      </form>
      {footer}
      {dropArea && createPortal(
        <div role="status" style={{ left: dropArea.left, top: dropArea.top, width: dropArea.width, height: dropArea.height }}
          className="pointer-events-none fixed z-50 p-3 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-150">
          <div className="grid size-full place-items-center rounded-2xl border-2 border-dashed border-ring bg-background/85 text-sm font-medium">
            Drop to attach
          </div>
        </div>, document.body)}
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
