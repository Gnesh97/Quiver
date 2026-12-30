import type { CheckProposal } from "@acp/shared";
import { approvalTextParts } from "../../lib/approval-text";
import { Button } from "../ui/button";

const statusLabels = {
  pending: "Suggested check",
  running: "Running check...",
  completed: "Passed",
  failed: "Failed",
  dismissed: "Dismissed"
};

function visibleText(text: string) {
  const { parts, hiddenLength, tail } = approvalTextParts(text);
  return (
    <>
      {parts.map((part) => part.text)}
      {hiddenLength > 0 && <span className="text-attention">… {hiddenLength} characters hidden …</span>}
      {tail.map((part) => part.text)}
    </>
  );
}

export function CheckCard({ check, busy, onRun, onDismiss }: {
  check: CheckProposal;
  busy: boolean;
  onRun: () => void;
  onDismiss: () => void;
}) {
  const command = check.command.map((arg) => /[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg).join(" ");
  const settled = check.status === "completed" || check.status === "failed";
  return (
    <section className="min-w-0 space-y-2 rounded-xl border bg-card p-3 text-sm">
      <div role="status" className="flex items-baseline justify-between gap-2">
        <h2 className="font-semibold">{statusLabels[check.status]}</h2>
        {settled && check.exitCode !== null && (
          <span className="text-xs text-muted-foreground">Exit code {check.exitCode}</span>
        )}
      </div>
      <p className="break-words">{check.reason}</p>
      <code dir="ltr" className="block max-h-28 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-2 font-mono text-xs">
        {visibleText(command)}
      </code>
      {check.status === "pending" && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy} onClick={onRun}>Run &amp; share output</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onDismiss}>Dismiss</Button>
        </div>
      )}
      {check.output && (
        <details className="q-disclosure">
          <summary className="cursor-pointer text-xs font-medium">View output</summary>
          <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-all font-mono text-xs">
            {visibleText(check.output)}
          </pre>
        </details>
      )}
    </section>
  );
}
