import { modelName } from "@/lib/model-picker";
import type { CreateTaskInput, DryRunPreview, ProviderState } from "@acp/shared";
import { TASK_PROFILES } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { permissionModeLabel, planWarning } from "@/lib/copy";
import { accountName, plannedInput } from "@/lib/plan";

/** What would happen if the task ran now, shown before anything starts. */
export function PlanDrawer({ input, preview, providers, starting, onRun, onCancel }: {
  /** The request the preview was made for: Run sends exactly this. */
  input: CreateTaskInput;
  preview: DryRunPreview;
  providers: ProviderState[];
  starting: boolean;
  onRun: (input: CreateTaskInput) => void;
  onCancel: () => void;
}) {
  const { routing, contextSummary } = preview;
  const permissionMode = preview.permissionMode ?? input.permissionMode ?? "auto_edit";
  const name = (id: string) => accountName(id, providers);
  // The service warns about uncommitted changes too; one line says it.
  const warnings = preview.warnings.filter((warning) => !(preview.dirtyRepo && /uncommitted/i.test(warning)));
  const capabilities = preview.capabilities
    ? Object.entries(preview.capabilities)
      .filter(([, enabled]) => enabled)
      .map(([key]) => key.replace(/^supports/, "").replace(/[A-Z]/g, (letter) => ` ${letter}`).trim())
    : [];

  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card p-3 text-[13px]">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">Plan</h2>
        <Button size="xs" variant="ghost" type="button" onClick={onCancel}>Cancel</Button>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">Permission</dt>
        <dd className={permissionMode === "full_auto" ? "text-attention font-medium" : undefined}>
          {permissionModeLabel(permissionMode)}
        </dd>
        <dt className="text-muted-foreground">Account</dt>
        <dd className="break-all">{preview.selectedMembershipId ? name(preview.selectedMembershipId) : "Unavailable"}</dd>
        <dt className="text-muted-foreground">Backup order</dt>
        <dd className="break-words">{preview.fallbackOrder.map(name).join(" → ") || "None"}</dd>
        <dt className="text-muted-foreground">Branch</dt>
        <dd className="break-all font-mono text-xs leading-5">{preview.branchName}</dd>
        {routing && (<>
          <dt className="text-muted-foreground">Model</dt>
          <dd>{routing.model ? modelName(routing.model) : "Default model"}, {routing.tier} level, {routing.effort} effort</dd>
        </>)}
      </dl>
      {preview.dirtyRepo && <p className="text-attention">Uncommitted changes in this project. Commit or stash first.</p>}
      {warnings.map((warning) => <p key={warning} className="text-attention">{planWarning(warning)}</p>)}
      <details className="q-disclosure text-xs text-muted-foreground">
        <summary className="cursor-pointer text-foreground">Why this model?</summary>
        {routing?.rationale.length ? (
          <ul className="mt-2 list-disc space-y-1 pl-4">
            {routing.rationale.map((reason, index) => <li key={index}>{routing.model ? reason.replaceAll(routing.model, modelName(routing.model)) : reason}</li>)}
          </ul>
        ) : <p className="mt-2">No reason is available for this task.</p>}
      </details>
      <details className="q-disclosure text-xs text-muted-foreground">
        <summary className="cursor-pointer text-foreground">Details</summary>
        <div className="mt-2 flex flex-col gap-2">
          <p>Task type: {TASK_PROFILES[preview.profile].label}{preview.adapter && `, ${preview.adapter}`}</p>
          {routing && (
            <p className="tabular-nums">
              Oracle {routing.signals.oracleStrength}/2, impact {routing.signals.impactRadius}/2, depth {routing.signals.dependencyDepth}/2,
              ambiguity {routing.signals.ambiguity}/2, context {routing.signals.contextSize}/2
            </p>
          )}
          {contextSummary && (
            <p className="tabular-nums">
              {contextSummary.filesIncluded} files, about {contextSummary.totalTokensEstimate} of {contextSummary.budgetTokens} tokens,{" "}
              {contextSummary.secretsMasked} hidden secrets, {contextSummary.usedRipgrep ? "fast file search" : "basic file search"}
            </p>
          )}
          {capabilities.length > 0 && <p>{capabilities.join(", ")}</p>}
        </div>
      </details>
      <Button size="sm" type="button" className="self-end" disabled={starting || !preview.selectedMembershipId} onClick={() => onRun(plannedInput(input, preview))}>
        {starting ? "Starting..." : "Run"}
      </Button>
    </div>
  );
}
