import { useRef, useState, type ReactNode } from "react";
import type { IssueSelection } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { daemonApi, type DaemonConnection, type IssuePreview } from "@/api";

const FIELD = "w-full rounded-md border bg-card p-2 text-sm focus-visible:outline-2 focus-visible:outline-ring";

/** Shows exactly what an agent would get from a GitHub issue before anything starts. */
export function IssueDialog({ conn, workspaceId, initialInstructions, modelPicker, modelAvailable, pinnedModel, busy, error, onStartTask, onWriteSpec, onClose }: {
  conn: DaemonConnection;
  workspaceId: string;
  initialInstructions: string;
  modelPicker: ReactNode;
  modelAvailable: boolean;
  pinnedModel?: boolean;
  busy: boolean;
  /** Why starting failed. */
  error: string | null;
  /** Both resolve to whether it started. */
  onStartTask: (instructions: string, issue: IssueSelection) => Promise<boolean>;
  onWriteSpec: (instructions: string, issue: IssueSelection) => Promise<boolean>;
  onClose: () => void;
}) {
  const [ref, setRef] = useState("");
  const [instructions, setInstructions] = useState(initialInstructions);
  const [includeOutsiders, setIncludeOutsiders] = useState(false);
  const [outsiders, setOutsiders] = useState(0);
  const [seen, setSeen] = useState<IssuePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  // An answer to an earlier question must not be shown as the answer to this one.
  const revision = useRef(0);

  function forget() {
    revision.current++;
    setSeen(null);
    setFailure(null);
    setLoading(false);
  }

  async function show(include: boolean) {
    if (!ref.trim()) return;
    forget();
    const asked = revision.current;
    setLoading(true);
    try {
      const result = await daemonApi.previewIssue(conn, workspaceId, { ref, instructions, includeOutsiders: include });
      if (asked !== revision.current) return;
      setSeen(result);
      if (!include) setOutsiders(result.excludedComments);
    } catch (e: unknown) {
      if (asked === revision.current) setFailure(e instanceof Error ? e.message : String(e));
    }
    if (asked === revision.current) setLoading(false);
  }

  async function start(action: typeof onStartTask) {
    if (!seen || !modelAvailable || starting || busy) return;
    setStarting(true);
    const started = await action(instructions.trim() || "Resolve this issue.", { number: seen.number, includeOutsiders, hash: seen.hash });
    setStarting(false);
    if (started) onClose();
    // It may have changed meanwhile: it has to be looked at again.
    else setSeen(null);
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-h-[calc(100%-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Start from a GitHub issue</DialogTitle>
          <DialogDescription>Look at the text first. Other people wrote it, and the agent reads all of it.</DialogDescription>
        </DialogHeader>
        <div className="flex gap-2">
          <input aria-label="Issue link or number" placeholder="Issue link or number" value={ref} className={FIELD}
            onChange={(event) => { setRef(event.target.value); setIncludeOutsiders(false); setOutsiders(0); forget(); }}
            onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void show(includeOutsiders); } }} />
          <Button type="button" variant="outline" disabled={!ref.trim() || loading} onClick={() => void show(includeOutsiders)}>
            {loading ? "Reading..." : "Show"}
          </Button>
        </div>
        <textarea aria-label="Instructions" placeholder="Resolve this issue." rows={2} maxLength={4000} value={instructions}
          onChange={(event) => { setInstructions(event.target.value); forget(); }} className={`${FIELD} resize-y`} />
        <div className="flex flex-wrap items-center gap-2">
          {modelPicker}
          {pinnedModel && <p className="text-xs text-muted-foreground">A spec uses this model for drafting, review, and running its tasks.</p>}
        </div>
        {seen && (<>
          {seen.state !== "OPEN" && <p className="text-xs text-muted-foreground">This issue is closed.</p>}
          <pre aria-label="Text the agent gets" tabIndex={0}
            className="max-h-64 overflow-auto rounded-md border bg-card p-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{seen.prompt}</pre>
          {seen.truncated && <p className="text-xs text-muted-foreground">The issue is long, so only its beginning is sent.</p>}
          {seen.specTruncated && <p className="text-xs text-muted-foreground">A spec gets less of it than a task: only the first 6,000 characters.</p>}
        </>)}
        {(outsiders > 0 || includeOutsiders) && (
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={includeOutsiders} disabled={loading}
              onChange={(event) => { setIncludeOutsiders(event.target.checked); void show(event.target.checked); }} />
            Include comments from people who are not an owner, member or collaborator ({outsiders})
          </label>
        )}
        {(failure ?? error) && <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">{failure ?? error}</p>}
        <DialogFooter>
          <DialogClose asChild><Button type="button" variant="outline">Cancel</Button></DialogClose>
          <Button type="button" variant="outline" disabled={!seen || !modelAvailable || starting || busy} onClick={() => void start(onWriteSpec)}>Write a spec</Button>
          <Button type="button" disabled={!seen || !modelAvailable || starting || busy} onClick={() => void start(onStartTask)}>
            {starting ? "Starting..." : "Start task"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
