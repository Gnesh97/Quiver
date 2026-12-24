import { EvidenceBundlePayloadSchema } from "@acp/shared";
import type { Artifact, EvidenceBundlePayload } from "@acp/shared";

interface EvidenceBundlePanelProps {
  artifacts: Artifact[];
  canVerify: boolean;
  verifying: boolean;
  onVerify: () => Promise<void>;
  canEnqueueMerge: boolean;
  /** Why a merge would be refused, and how to fix it. */
  mergeBlocker: string | null;
  enqueuing: boolean;
  onEnqueueMerge: () => Promise<void>;
}

const severityClasses = {
  high: "border-rose-700 bg-rose-950 text-rose-200",
  medium: "border-amber-700 bg-amber-950 text-amber-200",
  low: "border-zinc-700 bg-zinc-800 text-zinc-300"
};

function EvidenceContent({ bundle }: { bundle: EvidenceBundlePayload }) {
  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap gap-x-3 text-zinc-400">
        <span>{bundle.diffLineCount} diff lines</span>
        <span>{bundle.riskyFiles.length} risky files</span>
      </div>
      <div className="space-y-1">
        <h3 className="font-medium text-zinc-300">Checks</h3>
        {bundle.checks.length === 0 && <p className="text-zinc-500">No checks configured.</p>}
        {bundle.checks.map((check, index) => (
          <details key={index} className="rounded border border-zinc-800 p-2">
            <summary className="cursor-pointer break-words text-zinc-300">
              <span className={`mr-2 rounded px-1.5 py-0.5 ${check.ok ? "bg-emerald-950 text-emerald-200" : "bg-rose-950 text-rose-200"}`}>
                {check.name} · {check.ok ? "Pass" : "Fail"}
              </span>
              {check.command}
            </summary>
            <p className="mt-2 text-zinc-400">Exit: {check.exitCode ?? "—"} · {check.durationMs} ms</p>
            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-zinc-900 p-2 font-mono text-zinc-300">
              {check.outputTail || "No output."}
            </pre>
          </details>
        ))}
      </div>
      <div className="space-y-1">
        <h3 className="font-medium text-zinc-300">Audit</h3>
        {bundle.audit ? (
          <>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="break-all rounded border border-cyan-800 bg-cyan-950 px-1.5 py-0.5 text-cyan-200">
                {bundle.audit.reviewerMembershipId ?? bundle.audit.reviewerAdapter ?? "Reviewer unavailable"}
              </span>
              {bundle.audit.sameMembershipFallback && (
                <span className="rounded border border-amber-700 bg-amber-950 px-1.5 py-0.5 text-amber-200">Same membership fallback</span>
              )}
            </div>
            <p className="whitespace-pre-wrap break-words text-zinc-400">{bundle.audit.summary}</p>
            {bundle.audit.findings.length > 0 ? (
              <ul className="space-y-1">
                {bundle.audit.findings.map((finding, index) => (
                  <li key={index} className="rounded border border-zinc-800 p-2">
                    <span className={`rounded border px-1.5 py-0.5 ${severityClasses[finding.severity]}`}>{finding.severity}</span>
                    {finding.filePath && <p className="mt-1 break-all font-mono text-zinc-400">{finding.filePath}</p>}
                    <p className="mt-1 whitespace-pre-wrap break-words text-zinc-300">{finding.summary}</p>
                  </li>
                ))}
              </ul>
            ) : <p className="text-zinc-500">No findings.</p>}
          </>
        ) : <p className="text-zinc-500">No audit available.</p>}
      </div>
      {bundle.riskyFiles.length > 0 && (
        <div>
          <h3 className="mb-1 font-medium text-zinc-300">Risky files</h3>
          <ul className="space-y-1 break-all font-mono text-amber-200">
            {bundle.riskyFiles.map((file, index) => <li key={index}>{file}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

export function EvidenceBundlePanel({ artifacts, canVerify, verifying, onVerify, canEnqueueMerge, mergeBlocker, enqueuing, onEnqueueMerge }: EvidenceBundlePanelProps) {
  const latest = artifacts.filter((artifact) => artifact.kind === "evidence_bundle")
    .reduce<Artifact | undefined>((current, artifact) =>
      !current || Date.parse(artifact.createdAt) >= Date.parse(current.createdAt) ? artifact : current, undefined);
  const parsed = latest ? EvidenceBundlePayloadSchema.safeParse(latest.payload) : null;

  return (
    <section aria-label="Evidence bundle" className="flex max-h-[40%] shrink-0 flex-col overflow-hidden rounded border border-zinc-800">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2">
        <h2 className="text-xs font-medium text-zinc-400">Evidence bundle</h2>
        {canEnqueueMerge && (
          <button type="button" disabled={enqueuing} onClick={() => void onEnqueueMerge()}
            className="ml-auto rounded border border-blue-700 bg-blue-950 px-2 py-1 text-xs text-blue-100 hover:bg-blue-900 disabled:opacity-40">
            Add to merge queue
          </button>
        )}
        <button type="button" disabled={!canVerify || verifying} onClick={() => void onVerify()}
          className="rounded border border-cyan-700 bg-cyan-950 px-2 py-1 text-xs text-cyan-100 hover:bg-cyan-900 disabled:opacity-40">
          {verifying ? "Verifying..." : "Verify Now"}
        </button>
        {canEnqueueMerge && mergeBlocker && (
          <p role="status" className="max-h-24 w-full overflow-auto whitespace-pre-wrap break-words text-xs text-amber-200">{mergeBlocker}</p>
        )}
      </div>
      <div className="min-h-0 overflow-auto p-3">
        {latest && parsed?.success ? (
          <EvidenceContent key={latest.id} bundle={parsed.data} />
        ) : (
          <p className="text-xs text-zinc-400">{latest ? "Evidence bundle payload is invalid." : "No evidence bundle yet."}</p>
        )}
      </div>
    </section>
  );
}
