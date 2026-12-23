import type { DryRunPreview } from "@acp/shared";
import { TASK_PROFILES } from "@acp/shared";

export interface DryRunCardProps {
  preview: DryRunPreview;
  onConfirm: () => void;
  onCancel: () => void;
  starting: boolean;
}

export function DryRunCard({ preview, onConfirm, onCancel, starting }: DryRunCardProps) {
  const capabilities = preview.capabilities
    ? Object.entries(preview.capabilities)
      .filter(([, enabled]) => enabled)
      .map(([key]) => key.replace(/^supports/, "").replace(/[A-Z]/g, (letter) => ` ${letter}`).trim())
    : [];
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
        onClick={onConfirm}
        className="mt-4 rounded bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {starting ? "Starting..." : "Confirm & Start"}
      </button>
    </div>
  );
}
