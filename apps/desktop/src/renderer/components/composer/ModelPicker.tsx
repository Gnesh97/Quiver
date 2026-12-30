import { useId, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import type { EffortLevel, ModelCatalog, ModelSelection } from "@acp/shared";
import { StatusDot } from "@/components/shell/StatusDot";
import { BlurSwap } from "@/components/ui/BlurSwap";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { field } from "@/lib/field";
import { useComposerPopover } from "@/lib/composer-popover";
import {
  chooseChatModel, chatEfforts, chooseModelTarget, choosePrimaryTarget, completeModelDraft, describeModelChoice, effortLabels, emptyModelTarget,
  type ModelDraft, type ModelTargetDraft
} from "@/lib/model-picker";
import { cn } from "@/lib/utils";
import "./ModelPicker.css";

const QUICK_EFFORTS = ["low", "medium", "high"] as const;
const press = "active:scale-[0.97] active:[scale:none]! active:transform-[scale(0.97)]";

interface ModelPickerProps {
  label: string;
  value: ModelSelection;
  catalog: ModelCatalog;
  onChange: (value: ModelSelection) => void;
  accountLabels?: Readonly<Record<string, string>>;
  disabled?: boolean;
  appliesNextTurn?: boolean;
  pinnedOnly?: boolean;
  hideSummary?: boolean;
  compact?: boolean;
  side?: "top" | "bottom";
  align?: "start" | "end";
}

export function ModelPicker({
  label, value, catalog, onChange, accountLabels = {}, disabled = false, appliesNextTurn = false,
  pinnedOnly = false, hideSummary = false, compact = false, side, align
}: ModelPickerProps) {
  const chat = label === "Chat model";
  const [chatOpen, setChatOpen] = useComposerPopover("model", chat);
  const [draft, setDraft] = useState<ModelDraft | null>(null);
  const headingId = useId();
  const summary = describeModelChoice(catalog, value, accountLabels);
  const manualDraft = value.mode === "pinned" ? value : { mode: "pinned" as const, primary: emptyModelTarget, fallback: null };
  const showSummary = !hideSummary && (!pinnedOnly || value.mode === "pinned");
  const complete = draft && completeModelDraft(catalog, draft);
  const editorChoice = complete?.mode === "auto" && pinnedOnly ? null : complete;
  const triggerLabel = [label, showSummary && summary.text, summary.unavailable && "Unavailable. Choose another model",
    appliesNextTurn && "Applies next turn"].filter(Boolean).join(" · ");

  function openEditor(open: boolean) {
    setDraft(open && !disabled ? (pinnedOnly ? manualDraft : value) : null);
  }

  return (
    <Popover modal={!chat} open={chat ? chatOpen : draft !== null} onOpenChange={chat ? setChatOpen : openEditor}>
      <PopoverTrigger asChild>
        <Button type="button" variant={compact ? "ghost" : "outline"} size="sm"
          className={compact
            ? cn("h-7 min-w-0 max-w-full shrink rounded-full border border-white/[0.08] bg-white/[0.04] px-2 text-xs text-muted-foreground hover:bg-white/[0.08] hover:text-foreground dark:hover:bg-white/[0.08]", press)
            : "model-picker-trigger"}
          disabled={disabled} aria-label={triggerLabel} title={triggerLabel}>
          {compact ? (
            <>
              <StatusDot tone={summary.unavailable ? "attention" : value.mode === "auto" ? "idle" : "ready"}
                label={summary.unavailable ? "Unavailable" : value.mode === "auto" ? "Auto" : "Ready"} />
              <BlurSwap valueKey={summary.text} className="min-w-0">
                <span className="max-w-28 truncate">{value.mode === "pinned" ? value.primary.model : "Auto"}</span>
              </BlurSwap>
              {appliesNextTurn && <span className="min-w-0 truncate text-[11px] text-muted-foreground">Applies next turn</span>}
            </>
          ) : (
            <>
              <span className="model-picker-trigger-content">
                <span className="model-picker-trigger-main">
                  <span>{label}</span>
                  {showSummary && <span className="model-picker-value">{summary.text}</span>}
                </span>
                {summary.unavailable && <span className="model-picker-warning">Unavailable · Choose another model</span>}
                {appliesNextTurn && <span className="model-picker-next">Applies next turn</span>}
              </span>
              <ChevronDown aria-hidden="true" />
            </>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent side={side ?? "top"} align={align ?? "end"} sideOffset={8}
        aria-labelledby={headingId} className={cn("model-picker-editor", (chat || compact || label === "Default task model") && "composer-pop")} collisionPadding={8}>
        {chat && <fieldset disabled={disabled} className="min-w-0">
          <legend id={headingId} className="sr-only">{label}</legend>
          <ChatModelRows catalog={catalog} accountLabels={accountLabels} value={value} onChange={onChange}
            onClose={() => setChatOpen(false)} />
        </fieldset>}
        {draft && <>
          <h2 id={headingId} className="text-sm font-medium">{label}</h2>
          <fieldset disabled={disabled} className="model-picker-fields">
            {!pinnedOnly && <label>
              Selection
              <select className={field} value={draft.mode} onChange={(event) => {
                setDraft(event.target.value === "auto" ? { mode: "auto" } : manualDraft);
              }}>
                <option value="auto">Auto</option>
                <option value="pinned">Manual</option>
              </select>
            </label>}
            {draft.mode === "pinned" && <>
              <TargetFields catalog={catalog} labels={accountLabels} target={draft.primary}
                onChange={(update) => setDraft(choosePrimaryTarget(catalog, draft, update))} />
              {catalog.length === 0 && <p>No accounts have manual models available.</p>}
              <label className="model-picker-backup-toggle">
                <input type="checkbox" checked={draft.fallback !== null} onChange={(event) => {
                  setDraft({ ...draft, fallback: event.target.checked ? emptyModelTarget : null });
                }} />
                Use a backup if the limit is reached
              </label>
              {draft.fallback && (
                <fieldset className="model-picker-fields model-picker-backup">
                  <legend>Backup model</legend>
                  <TargetFields catalog={catalog} labels={accountLabels} target={draft.fallback} backupFor={draft.primary.accountId}
                    onChange={(update) => setDraft({
                      ...draft, fallback: chooseModelTarget(catalog, draft.fallback ?? emptyModelTarget, update)
                    })} />
                </fieldset>
              )}
            </>}
          </fieldset>
          <div className="model-picker-actions">
            <Button type="button" size="sm" variant="ghost" className={press} onClick={() => setDraft(null)}>Cancel</Button>
            <Button type="button" size="sm" className={press} disabled={disabled || !editorChoice} onClick={() => {
              if (!editorChoice) return;
              setDraft(null);
              onChange(editorChoice);
            }}>Apply</Button>
          </div>
        </>}
      </PopoverContent>
    </Popover>
  );
}

function ChatModelRows({ catalog, accountLabels, value, onChange, onClose }: Pick<ModelPickerProps,
  "catalog" | "accountLabels" | "value" | "onChange"> & { onClose: () => void }) {
  const primary = value.mode === "pinned" ? value.primary : null;
  const account = catalog.find(a => a.accountId === primary?.accountId);
  const selected = account?.models.find(m => m.model === primary?.model);
  const row = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-secondary";

  function apply(next: ModelSelection | null, close: boolean) {
    if (!next) return;
    onChange(next);
    if (close) onClose();
  }

  return <>
    <button type="button" className={row} aria-pressed={!primary} onClick={() => apply({ mode: "auto" }, true)}>
      Auto
      {!primary && <Check className="ml-auto size-4" aria-hidden="true" />}
    </button>
    {catalog.map(({ accountId, models }) => models.map(({ model, efforts }) => {
      const active = primary?.accountId === accountId && primary.model === model;
      return <button type="button" key={JSON.stringify([accountId, model])} className={row} aria-pressed={active}
        disabled={!efforts.length} onClick={() => apply(chooseChatModel(catalog, value, { accountId, model }), true)}>
        <span className="min-w-0 flex-1">
          <span className="block truncate">{model}</span>
          {catalog.length > 1 && <span className="block truncate text-xs text-muted-foreground">
            {accountLabels?.[accountId] ?? accountId}
          </span>}
        </span>
        {active && <Check className="size-4 shrink-0" aria-hidden="true" />}
      </button>;
    }))}
    <div role="group" aria-label="Reasoning" className="mt-2 flex gap-0.5 rounded-lg bg-background/60 p-0.5">
      {chatEfforts(selected?.efforts).map(effort => <button key={effort} type="button" aria-pressed={primary?.reasoningEffort === effort}
        disabled={!selected?.efforts.includes(effort)}
        className="flex-1 rounded-md py-1 text-xs enabled:hover:bg-accent aria-pressed:bg-secondary disabled:opacity-50"
        onClick={() => primary && apply(chooseChatModel(catalog, value, primary, effort), false)}>
        {effortLabels[effort]}
      </button>)}
    </div>
  </>;
}

function TargetFields({ catalog, labels, target, backupFor, onChange }: {
  catalog: ModelCatalog;
  labels: Readonly<Record<string, string>>;
  target: ModelTargetDraft;
  backupFor?: string;
  onChange: (update: Partial<ModelTargetDraft>) => void;
}) {
  const account = catalog.find(({ accountId }) => accountId === target.accountId);
  const model = account?.models.find((entry) => entry.model === target.model);
  const quickEfforts = backupFor === undefined ? QUICK_EFFORTS.filter((effort) => model?.efforts.includes(effort)) : [];
  const backupIds = backupFor === undefined ? null : catalog.find(({ accountId }) => accountId === backupFor)?.backupAccountIds ?? [];
  const prefix = backupFor === undefined ? "" : "Backup ";

  return <>
    <label>
      {prefix}Account
      <select className={field} value={target.accountId} onChange={(event) => onChange({ accountId: event.target.value })}>
        <option value="" disabled>Choose an account</option>
        {target.accountId && !account && <option value={target.accountId} disabled>{labels[target.accountId] ?? target.accountId} (Unavailable)</option>}
        {catalog.map(({ accountId }) => (
          <option key={accountId} value={accountId} disabled={backupIds !== null && !backupIds.includes(accountId)}>
            {labels[accountId] ?? accountId}
          </option>
        ))}
      </select>
    </label>
    <label>
      {prefix}Model
      <select className={field} value={target.model} disabled={!account} onChange={(event) => onChange({ model: event.target.value })}>
        <option value="" disabled>Choose a model</option>
        {target.model && !model && <option value={target.model} disabled>{target.model} (Unavailable)</option>}
        {account?.models.map(({ model }) => <option key={model} value={model}>{model}</option>)}
      </select>
    </label>
    <label>
      {prefix}Effort
      <select className={field} value={target.reasoningEffort} disabled={!model}
        onChange={(event) => onChange({ reasoningEffort: event.target.value as EffortLevel })}>
        <option value="" disabled>Choose an effort</option>
        {target.reasoningEffort && !model?.efforts.includes(target.reasoningEffort) && (
          <option value={target.reasoningEffort} disabled>{effortLabels[target.reasoningEffort]} (Unavailable)</option>
        )}
        {model?.efforts.map((effort) => <option key={effort} value={effort}>{effortLabels[effort]}</option>)}
      </select>
    </label>
    {quickEfforts.length > 0 && (
      <div role="group" aria-label="Quick effort" className="model-picker-efforts">
        {quickEfforts.map((effort) => (
          <button key={effort} type="button" aria-pressed={target.reasoningEffort === effort}
            className={cn("model-picker-effort", press)}
            onClick={() => onChange({ reasoningEffort: effort })}>{effortLabels[effort]}</button>
        ))}
      </div>
    )}
  </>;
}
