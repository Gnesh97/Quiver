import { planWarning } from "@/lib/copy";
import { useState } from "react";
import type { DryRunPreview, EffortLevel, ModelTier, RoutingOverride } from "@acp/shared";
import { EffortLevelSchema, ModelTierSchema, TASK_PROFILES } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { field } from "@/lib/field";

export interface DryRunCardProps {
  preview: DryRunPreview;
  onConfirm: (override?: RoutingOverride) => void;
  onCancel: () => void;
  starting: boolean;
}

export function DryRunCard({ preview, onConfirm, onCancel, starting }: DryRunCardProps) {
  const [tier, setTier] = useState<ModelTier | "auto">("auto");
  const [effort, setEffort] = useState<EffortLevel | "auto">("auto");
  const { routing, contextSummary } = preview;
  const capabilities = preview.capabilities
    ? Object.entries(preview.capabilities)
      .filter(([, enabled]) => enabled)
      .map(([key]) => key.replace(/^supports/, "").replace(/[A-Z]/g, (letter) => ` ${letter}`).trim())
    : [];

  function confirm() {
    const override: RoutingOverride = {
      ...(tier !== "auto" ? { tier } : {}),
      ...(effort !== "auto" ? { effort } : {})
    };
    onConfirm(routing && (tier !== "auto" || effort !== "auto") ? override : undefined);
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card p-3 text-[13px]">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">Plan</h2>
        <Button size="xs" variant="ghost" type="button" onClick={onCancel}>Cancel</Button>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">Account</dt>
        <dd className="break-all">{preview.selectedMembershipId ?? "Unavailable"}</dd>
        <dt className="text-muted-foreground">Backup order</dt>
        <dd className="break-words">{preview.fallbackOrder.join(" → ") || "None"}</dd>
        <dt className="text-muted-foreground">Branch</dt>
        <dd className="break-all font-mono text-xs leading-5">{preview.branchName}</dd>
        {routing && (<>
          <dt className="text-muted-foreground">Model</dt>
          <dd>{routing.model ?? "Default model"}, {routing.tier} level, {routing.effort} effort</dd>
        </>)}
      </dl>
      {preview.dirtyRepo && !preview.warnings.some((warning) => /uncommitted/i.test(warning)) && <p className="text-attention">Uncommitted changes in this project. Commit or stash them first.</p>}
      {preview.warnings.map((warning) => <p key={warning} className="text-attention">{planWarning(warning)}</p>)}
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer text-foreground">Details</summary>
        <div className="mt-2 flex flex-col gap-2">
          <p>Task type: {TASK_PROFILES[preview.profile].label}{preview.adapter && `, ${preview.adapter}`}</p>
          {routing && (<>
            <p className="tabular-nums">
              Oracle {routing.signals.oracleStrength}/2, impact {routing.signals.impactRadius}/2, depth {routing.signals.dependencyDepth}/2,
              ambiguity {routing.signals.ambiguity}/2, context {routing.signals.contextSize}/2
            </p>
            {routing.rationale.length > 0 && (
              <ul className="list-disc space-y-1 pl-4">
                {routing.rationale.map((reason, index) => <li key={index}>{reason}</li>)}
              </ul>
            )}
          </>)}
          {contextSummary && (
            <p className="tabular-nums">
              {contextSummary.filesIncluded} files, about {contextSummary.totalTokensEstimate} of {contextSummary.budgetTokens} tokens,{" "}
              {contextSummary.secretsMasked} hidden secrets, {contextSummary.usedRipgrep ? "fast file search" : "basic file search"}
            </p>
          )}
          {capabilities.length > 0 && <p>{capabilities.join(", ")}</p>}
        </div>
      </details>
      <div className="flex flex-wrap items-end gap-2">
        {routing && ([
          ["Model level", tier, setTier, ModelTierSchema.options],
          ["Effort", effort, setEffort, EffortLevelSchema.options]
        ] as const).map(([label, value, set, options]) => (
          <label key={label} className="flex min-w-28 flex-col gap-1 text-xs text-muted-foreground">
            {label}
            <select value={value} disabled={starting} onChange={(event) => (set as (next: string) => void)(event.target.value)} className={field}>
              <option value="auto">Automatic</option>
              {options.map((option) => <option key={option} value={option}>{option}</option>)}
            </select>
          </label>
        ))}
        <Button size="sm" type="button" className="ml-auto" disabled={starting || !preview.selectedMembershipId} onClick={confirm}>
          {starting ? "Starting..." : "Run"}
        </Button>
      </div>
    </div>
  );
}
