import type { ModelCatalog, ModelSelection } from "@acp/shared";
import { useState } from "react";
import { Check } from "lucide-react";
import { StatusDot } from "@/components/shell/StatusDot";
import { BlurSwap } from "@/components/ui/BlurSwap";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useComposerPopover } from "@/lib/composer-popover";
import { chatEfforts, chooseChatModel, describeModelChoice, effortLabels, MODEL_FAMILIES, modelFamily, type ModelFamily } from "@/lib/model-picker";
import { cn } from "@/lib/utils";
import { WorkerSettings, type WorkerSettingsProps } from "./WorkerMenuPopover";

interface Choice {
  value: ModelSelection;
  onChange: (value: ModelSelection) => void;
  disabled?: boolean;
}

interface MenuProps {
  catalog: ModelCatalog;
  accountLabels?: Readonly<Record<string, string>>;
  model: Choice;
  worker?: Choice;
  settings?: WorkerSettingsProps;
  appliesNextTurn?: boolean;
}

export function ComposerModelMenu(props: MenuProps) {
  const { catalog, accountLabels = {}, model, worker, settings, appliesNextTurn } = props;
  const [open, setOpen] = useComposerPopover("model");
  const summary = describeModelChoice(catalog, model.value, accountLabels);
  const fullAuto = settings?.permissionMode === "full_auto";
  const label = worker ? "Models" : settings ? "Task model" : "Note model";
  const title = [label, summary.text, summary.unavailable && "Unavailable. Choose another model",
    appliesNextTurn && "Applies next turn", fullAuto && "Full auto"].filter(Boolean).join(" · ");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="sm" aria-label={title} title={title}
          disabled={model.disabled && !worker}
          className={cn(
            "h-7 min-w-0 max-w-full shrink rounded-full border border-white/[0.08] bg-white/[0.04] px-2 text-xs text-muted-foreground hover:bg-white/[0.08] hover:text-foreground dark:hover:bg-white/[0.08]",
            fullAuto && "border-attention/40 bg-attention/10 text-attention hover:bg-attention/15 hover:text-attention dark:hover:bg-attention/15 aria-expanded:bg-attention/15 aria-expanded:text-attention"
          )}>
          <StatusDot tone={summary.unavailable ? "attention" : model.value.mode === "auto" ? "idle" : "ready"}
            label={summary.unavailable ? "Unavailable" : model.value.mode === "auto" ? "Auto" : "Ready"} />
          <BlurSwap valueKey={summary.text} className="min-w-0">
            <span className="max-w-28 truncate">{model.value.mode === "pinned" ? model.value.primary.model : "Auto"}</span>
          </BlurSwap>
          {appliesNextTurn && <span className="min-w-0 truncate text-[11px]">Applies next turn</span>}
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} collisionPadding={{ top: 36, bottom: 8, left: 8, right: 8 }}
        aria-label={label} className="composer-pop flex w-80 max-w-(--radix-popover-content-available-width) max-h-(--radix-popover-content-available-height) flex-col">
        <ComposerModelMenuBody {...props} onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

export function ComposerModelMenuBody({ model, worker, settings, catalog, accountLabels, onClose }: MenuProps & { onClose: () => void }) {
  const rows = { catalog, accountLabels, onClose };
  const panel = "flex min-h-0 flex-col overflow-x-hidden overflow-y-auto";
  const controls = settings && <WorkerSettings {...settings} />;

  if (!worker) return <div className={panel}>
    <ChatModelRows {...rows} {...model} />
    {controls}
  </div>;

  return (
    <Tabs defaultValue="orchestrator" className="min-h-0">
      <TabsList aria-label="Models" className="w-full shrink-0">
        <TabsTrigger value="orchestrator">Orchestrator</TabsTrigger>
        <TabsTrigger value="worker">Worker</TabsTrigger>
      </TabsList>
      <TabsContent value="orchestrator" className={`${panel} q-tab-fade`}>
        <ChatModelRows {...rows} {...model} />
      </TabsContent>
      <TabsContent value="worker" className={`${panel} q-tab-fade`}>
        <ChatModelRows {...rows} {...worker} />
        {controls}
      </TabsContent>
    </Tabs>
  );
}

function ChatModelRows({ catalog, accountLabels, value, onChange, disabled, onClose }: Choice & Pick<MenuProps, "catalog" | "accountLabels"> & { onClose: () => void }) {
  const primary = value.mode === "pinned" ? value.primary : null;
  const account = catalog.find(a => a.accountId === primary?.accountId);
  const selected = account?.models.find(m => m.model === primary?.model);
  const row = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-secondary";

  const [family, setFamily] = useState<ModelFamily | "All">("All");
  const present = MODEL_FAMILIES.filter(name => catalog.some(({ models }) => models.some(({ model }) => modelFamily(model) === name)));
  // A family that has since left the catalog must not leave the list empty.
  const shown = family !== "All" && present.includes(family) ? family : "All";

  function apply(next: ModelSelection | null, close: boolean) {
    if (!next) return;
    onChange(next);
    if (close) onClose();
  }

  return <fieldset disabled={disabled} className="flex min-h-20 min-w-0 flex-col">
    {present.length > 1 && <div role="group" aria-label="Model family" className="my-1.5 flex shrink-0 gap-1">
      {(["All", ...present] as const).map(name => <button key={name} type="button" aria-pressed={shown === name} onClick={() => setFamily(name)}
        className="rounded-full border border-white/[0.08] px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-secondary aria-pressed:text-foreground">
        {name}
      </button>)}
    </div>}
    <div className="min-h-0 max-h-[280px] overflow-y-auto overscroll-contain">
      <button type="button" className={row} aria-pressed={!primary} onClick={() => apply({ mode: "auto" }, true)}>
        Auto
        {!primary && <Check className="ml-auto size-4" aria-hidden="true" />}
      </button>
      {catalog.map(({ accountId, models }) => models.filter(({ model }) => shown === "All" || modelFamily(model) === shown).map(({ model, efforts }) => {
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
    </div>
    <div role="group" aria-label="Reasoning" className="mt-2 flex shrink-0 gap-0.5 rounded-lg bg-background/60 p-0.5">
      {chatEfforts(selected?.efforts).map(effort => <button key={effort} type="button" aria-pressed={primary?.reasoningEffort === effort}
        disabled={!selected?.efforts.includes(effort)}
        className="flex-auto whitespace-nowrap rounded-md px-1 py-1 text-xs enabled:aria-[pressed=false]:hover:bg-accent aria-pressed:bg-foreground aria-pressed:text-background aria-pressed:font-semibold focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
        onClick={() => primary && apply(chooseChatModel(catalog, value, primary, effort), false)}>
        {effortLabels[effort]}
      </button>)}
    </div>
  </fieldset>;
}
