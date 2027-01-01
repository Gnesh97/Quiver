import { EvidenceBundlePayloadSchema } from "@acp/shared";
import type { Artifact, BranchRebaseStatus, EvidenceBundlePayload } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { SkeletonLines } from "@/components/ui/skeleton";
import { CircleCheck, CircleX, TriangleAlert } from "lucide-react";
import { checksSummary } from "@/lib/checks";
import { conflictWarning } from "@/lib/copy";
import { PullRequestActions } from "./PullRequestActions";

interface ChecksTabProps {
  loading: boolean;
  loadError: string | null;
  /** The checks can be read but the changes cannot: merge and publishing stay locked. */
  diffError?: string | null;
  onRetry: () => void;
  artifacts: Artifact[];
  canVerify: boolean;
  verifying: boolean;
  onVerify: () => Promise<void>;
  canEnqueueMerge: boolean;
  /** Why a merge would be refused, and how to fix it. */
  mergeBlocker: string | null;
  enqueuing: boolean;
  onEnqueueMerge: () => Promise<void>;
  /** What happened to this task that needs saying, newest last. */
  notices: { id: number; text: string }[];
  /** Set for a task that waits to be merged. */
  rebase: BranchRebaseStatus | undefined;
  mainBranch: string;
  updating: boolean;
  onUpdateFromMain: () => Promise<void>;
  pullRequest: React.ComponentProps<typeof PullRequestActions>;
}

const MAX_LISTED_FILES = 20;

const severityClasses = {
  high: "border-failed/40 bg-failed/10 text-failed",
  medium: "border-attention/40 bg-attention/10 text-attention",
  low: "border-border bg-secondary text-foreground"
};

function EvidenceContent({ bundle }: { bundle: EvidenceBundlePayload }) {
  const { ok, partial, text } = checksSummary(bundle);
  const Icon = !ok ? CircleX : partial ? TriangleAlert : CircleCheck;
  const color = !ok ? "text-failed" : partial ? "text-attention" : "text-ready";
  return (
    <div className="flex flex-col gap-3 text-xs">
      <div>
        <p className={`flex items-center gap-1.5 text-sm font-medium ${color}`}>
          <Icon aria-hidden="true" className="size-4 shrink-0" />
          {text}
        </p>
        <p className="text-muted-foreground">{bundle.diffLineCount} diff lines, {bundle.riskyFiles.length} risky files</p>
      </div>
      <div className="space-y-1">
        <h3 className="font-medium text-foreground">Checks</h3>
        {bundle.checks.length === 0 && <p className="text-subtle-foreground">No checks configured.</p>}
        {bundle.checks.map((check, index) => (
          <details key={index} className="q-disclosure rounded-md border border-border p-2">
            <summary className="cursor-pointer break-words text-foreground">
              <span className={`mr-2 rounded-md px-1.5 py-0.5 ${check.ok ? "bg-ready/10 text-ready" : "bg-failed/10 text-failed"}`}>
                {check.name} · {check.ok ? "Pass" : "Fail"}
              </span>
              {check.command}
            </summary>
            <p className="mt-2 text-muted-foreground">Exit: {check.exitCode ?? "—"} · {check.durationMs} ms</p>
            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-card p-2 font-mono text-foreground">
              {check.outputTail || "No output."}
            </pre>
          </details>
        ))}
      </div>
      <div className="space-y-1">
        <h3 className="font-medium text-foreground">Audit</h3>
        {bundle.audit ? (
          <>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="break-all rounded-md border border-border bg-secondary px-1.5 py-0.5 text-foreground">
                {bundle.audit.reviewerMembershipId ?? bundle.audit.reviewerAdapter ?? "Reviewer unavailable"}
              </span>
              {bundle.audit.sameMembershipFallback && (
                <span className="rounded-md border border-attention/40 bg-attention/10 px-1.5 py-0.5 text-attention">Reviewed by the same account</span>
              )}
            </div>
            <p className="whitespace-pre-wrap break-words text-muted-foreground">{bundle.audit.summary}</p>
            {bundle.audit.findings.length > 0 ? (
              <ul className="space-y-1">
                {bundle.audit.findings.map((finding, index) => (
                  <li key={index} className="rounded-md border border-border p-2">
                    <span className={`rounded-md border px-1.5 py-0.5 ${severityClasses[finding.severity]}`}>{finding.severity}</span>
                    {finding.filePath && <p className="mt-1 break-all font-mono text-muted-foreground">{finding.filePath}</p>}
                    <p className="mt-1 whitespace-pre-wrap break-words text-foreground">{finding.summary}</p>
                  </li>
                ))}
              </ul>
            ) : <p className="text-subtle-foreground">No findings.</p>}
          </>
        ) : <p className="text-subtle-foreground">No audit available.</p>}
      </div>
      {bundle.riskyFiles.length > 0 && (
        <div>
          <h3 className="mb-1 font-medium text-foreground">Risky files</h3>
          <ul className="space-y-1 break-all font-mono text-attention">
            {bundle.riskyFiles.map((file, index) => <li key={index}>{file}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

export function ChecksTab({ loading, loadError, diffError, onRetry, artifacts, canVerify, verifying, onVerify, canEnqueueMerge, mergeBlocker, enqueuing, onEnqueueMerge, notices, rebase, mainBranch, updating, onUpdateFromMain, pullRequest }: ChecksTabProps) {
  const latest = artifacts.filter((artifact) => artifact.kind === "evidence_bundle")
    .reduce<Artifact | undefined>((current, artifact) =>
      !current || Date.parse(artifact.createdAt) >= Date.parse(current.createdAt) ? artifact : current, undefined);
  const parsed = latest ? EvidenceBundlePayloadSchema.safeParse(latest.payload) : null;

  return (
    <section aria-label="Checks and review" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <h2 className="text-xs font-medium text-muted-foreground">Checks and review</h2>
        {canEnqueueMerge && (
          <Button size="sm" type="button" disabled={enqueuing} onClick={() => void onEnqueueMerge()} className="ml-auto">
            Add to merge queue
          </Button>
        )}
        <Button size="sm" variant="secondary" type="button" disabled={!canVerify || verifying} onClick={() => void onVerify()}>
          {verifying ? "Verifying..." : "Run checks"}
        </Button>
        <PullRequestActions {...pullRequest} />
        {canEnqueueMerge && mergeBlocker && (
          <p role="status" className="max-h-24 w-full overflow-auto whitespace-pre-wrap break-words text-xs text-attention">{mergeBlocker}</p>
        )}
      </div>
      <div className="min-h-0 overflow-auto p-3">
        {notices.length > 0 && (
          <ul aria-label="Task notices" className="mb-3 flex flex-col gap-1 rounded-md border border-attention/40 p-2 text-xs text-attention">
            {notices.map(({ id, text }) => <li key={id} className="whitespace-pre-wrap break-words">{text}</li>)}
          </ul>
        )}
        {rebase && rebase.status !== "up_to_date" && (
          <div className="mb-3 flex flex-col items-start gap-2 rounded-md border border-attention/40 p-2 text-xs">
            <p role="status" className="text-attention">{conflictWarning(rebase, mainBranch) ?? `${mainBranch} has new changes`}</p>
            {rebase.conflictingFiles.length > 0 && (
              <ul className="break-all font-mono text-muted-foreground">
                {rebase.conflictingFiles.slice(0, MAX_LISTED_FILES).map((file) => <li key={file}>{file}</li>)}
              </ul>
            )}
            {rebase.conflictingFiles.length > MAX_LISTED_FILES && (
              <p className="text-muted-foreground">and {rebase.conflictingFiles.length - MAX_LISTED_FILES} more</p>
            )}
            <Button size="xs" type="button" variant="outline" disabled={updating} onClick={() => void onUpdateFromMain()}>
              {updating ? "Updating..." : "Update to latest"}
            </Button>
          </div>
        )}
        {!loadError && diffError && (
          <div className="flex flex-col items-start gap-2 text-xs">
            <p role="alert" className="break-words text-failed">{diffError}</p>
            <Button size="sm" variant="outline" type="button" onClick={onRetry}>Retry</Button>
          </div>
        )}
        {loadError ? (
          <div className="flex flex-col items-start gap-2 text-xs">
            <p role="alert" className="break-words text-failed">{loadError}</p>
            <Button size="sm" variant="outline" type="button" onClick={onRetry}>Retry</Button>
          </div>
        ) : loading ? (
          <SkeletonLines label="Loading checks" />
        ) : latest && parsed?.success ? (
          <EvidenceContent key={latest.id} bundle={parsed.data} />
        ) : (
          <p className="text-xs text-muted-foreground">{latest ? "The check results could not be read." : "No checks have run yet. Test results and review notes appear here."}</p>
        )}
      </div>
    </section>
  );
}
