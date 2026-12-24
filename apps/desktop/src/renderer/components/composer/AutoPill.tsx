import { useEffect, useState } from "react";
import type { CreateTaskInput, DryRunPreview, ProviderState } from "@acp/shared";
import { EffortLevelSchema, ModelTierSchema } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { accountLabel } from "@/lib/copy";
import { field } from "@/lib/field";
import { accountProblem, pillLabel, type Pill } from "@/lib/plan";

type Preview = (input: CreateTaskInput) => Promise<DryRunPreview | null>;

/** Who runs the next task and how hard it thinks. Everything starts on Auto. */
export function AutoPill({ pill, onChange, providers, input, onPreview }: {
  pill: Pill;
  onChange: (pill: Pill) => void;
  providers: ProviderState[];
  input: CreateTaskInput;
  onPreview: Preview;
}) {
  const [why, setWhy] = useState(false);
  const picks = [
    ["Account", "membershipId", providers.filter((p) => p.enabled).map((p) => [p.membershipId, accountLabel(p, Date.now())])],
    ["Model level", "tier", ModelTierSchema.options.map((value) => [value, value])],
    ["Effort", "effort", EffortLevelSchema.options.map((value) => [value, value])]
  ] as const;

  return (
    <Popover onOpenChange={(open) => { if (!open) setWhy(false); }}>
      <PopoverTrigger asChild>
        <Button type="button" size="sm" variant="ghost" className="max-w-52" aria-label={`Account and model: ${pillLabel(pill, providers)}`}>
          <span className="truncate">{pillLabel(pill, providers)}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent aria-label="Account and model" className="flex flex-col gap-2 text-[13px]">
        {picks.map(([label, key, options]) => (
          <label key={key} className="flex flex-col gap-1 text-xs text-muted-foreground">
            {label}
            <select className={field} value={pill[key] ?? ""} onChange={(event) => onChange({ ...pill, [key]: event.target.value || undefined })}>
              <option value="">Auto</option>
              {options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
            </select>
          </label>
        ))}
        <Button type="button" size="xs" variant="ghost" className="self-start" aria-expanded={why} onClick={() => setWhy((open) => !open)}>
          Why this model?
        </Button>
        {why && (!input.workspaceId || !input.prompt
          ? <p className="text-xs text-muted-foreground">Write the task first.</p>
          // A new request is a new question, so an old answer is never shown.
          : <Rationale key={JSON.stringify(input)} input={input} providers={providers} onPreview={onPreview} />)}
      </PopoverContent>
    </Popover>
  );
}

function Rationale({ input, providers, onPreview }: { input: CreateTaskInput; providers: ProviderState[]; onPreview: Preview }) {
  const [result, setResult] = useState<DryRunPreview | null>();
  useEffect(() => {
    let current = true;
    void onPreview(input).then((value) => { if (current) setResult(value); });
    return () => { current = false; };
    // Asked once: the key above remounts this for another request.
  }, []);
  if (result === undefined) return <p role="status" className="text-xs text-muted-foreground">Checking...</p>;
  const problem = result && accountProblem(input.membershipId, result.selectedMembershipId, providers);
  // The reasons would describe another account's model, so the problem stands alone.
  if (problem) return <p role="status" className="text-xs text-attention">{problem}</p>;
  const reasons = result?.routing?.rationale ?? [];
  if (!reasons.length) return <p role="status" className="text-xs text-muted-foreground">No reason is available for this task.</p>;
  return (
    <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
      {reasons.map((reason, index) => <li key={index}>{reason}</li>)}
    </ul>
  );
}
