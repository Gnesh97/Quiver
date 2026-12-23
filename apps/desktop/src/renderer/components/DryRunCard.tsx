import { useState } from "react";
import type { DryRunPreview, EffortLevel, ModelTier, RoutingOverride } from "@acp/shared";
import { EffortLevelSchema, ModelTierSchema, TASK_PROFILES } from "@acp/shared";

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
    <div className="rounded-lg border border-cyan-800 bg-cyan-950/20 p-4">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="font-semibold text-cyan-100">Dry-run preview</h2>
        <button className="text-sm text-zinc-400 hover:text-zinc-100" onClick={onCancel}>Cancel</button>
      </div>
      <dl className="grid grid-cols-2 gap-2 text-sm">
        <div>
          <dt className="text-zinc-400">Profile</dt>
          <dd>{TASK_PROFILES[preview.profile].label}</dd>
        </div>
        <div>
          <dt className="text-zinc-400">Branch</dt>
          <dd className="break-all font-mono">{preview.branchName}</dd>
        </div>
        <div>
          <dt className="text-zinc-400">Selected membership</dt>
          <dd className="break-all">{preview.selectedMembershipId ?? "Unavailable"}</dd>
          {preview.adapter && <dd className="text-xs text-zinc-400">{preview.adapter}</dd>}
        </div>
        <div>
          <dt className="text-zinc-400">Fallback order</dt>
          <dd className="break-words">{preview.fallbackOrder.join(" → ") || "None"}</dd>
        </div>
      </dl>
      {routing && (
        <section className="mt-3 space-y-2 border-t border-cyan-900 pt-3 text-xs">
          <h3 className="font-medium text-cyan-100">Routing recommendation</h3>
          <div className="flex flex-wrap gap-1">
            {([
              ["Oracle", routing.signals.oracleStrength],
              ["Impact", routing.signals.impactRadius],
              ["Depth", routing.signals.dependencyDepth],
              ["Ambiguity", routing.signals.ambiguity],
              ["Context", routing.signals.contextSize]
            ] as const).map(([label, score]) => (
              <span key={label} className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-zinc-300">
                {label} <span className="font-mono text-cyan-200">{score}/2</span>
              </span>
            ))}
          </div>
          <p className="break-words text-zinc-300">
            Recommended: <span className="font-medium text-cyan-100">{routing.tier} · {routing.model ?? "Default model"} · {routing.effort}</span>
          </p>
          {routing.rationale.length > 0 && (
            <ul className="list-disc space-y-1 pl-4 text-zinc-400">
              {routing.rationale.map((reason, index) => <li key={index}>{reason}</li>)}
            </ul>
          )}
          <div className="grid grid-cols-2 gap-2">
            <label className="flex min-w-0 flex-col gap-1 text-zinc-400">
              Tier override
              <select value={tier} disabled={starting} onChange={(event) => setTier(event.target.value as ModelTier | "auto")}
                className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-zinc-200">
                <option value="auto">auto</option>
                {ModelTierSchema.options.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
            <label className="flex min-w-0 flex-col gap-1 text-zinc-400">
              Effort override
              <select value={effort} disabled={starting} onChange={(event) => setEffort(event.target.value as EffortLevel | "auto")}
                className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-zinc-200">
                <option value="auto">auto</option>
                {EffortLevelSchema.options.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
          </div>
        </section>
      )}
      {contextSummary && (
        <section className="mt-3 border-t border-cyan-900 pt-3 text-xs">
          <h3 className="mb-1 font-medium text-cyan-100">Context summary</h3>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-zinc-400">
            <span>{contextSummary.filesIncluded} files</span>
            <span>~{contextSummary.totalTokensEstimate} / {contextSummary.budgetTokens} tokens</span>
            <span>{contextSummary.secretsMasked} masked secrets</span>
            <span>{contextSummary.usedRipgrep ? "rg" : "node fallback"}</span>
          </div>
        </section>
      )}
      {preview.dirtyRepo && (
        <div className="mt-3 rounded border border-amber-700 bg-amber-950/40 px-3 py-2 text-sm text-amber-200">
          Repository has uncommitted changes.
        </div>
      )}
      {capabilities.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1">
          {capabilities.map((capability) => (
            <span key={capability} className="rounded-full bg-zinc-800 px-2 py-1 text-xs text-zinc-300">
              {capability}
            </span>
          ))}
        </div>
      )}
      {preview.warnings.map((warning) => (
        <p key={warning} className="mt-2 text-sm text-amber-300">{warning}</p>
      ))}
      <button
        disabled={starting || !preview.selectedMembershipId}
        onClick={confirm}
        className="mt-4 rounded bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {starting ? "Starting..." : "Confirm & Start"}
      </button>
    </div>
  );
}
