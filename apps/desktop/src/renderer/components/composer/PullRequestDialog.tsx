import { useEffect, useState } from "react";
import type { CreateTaskInput, PullRequestPreviewInput } from "@acp/shared";
import { daemonApi, type DaemonConnection, type OpenPullRequest, type PullRequestPreview } from "@/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

function previewInput(number: number): PullRequestPreviewInput {
  return { number, includeOutsiders: false, checks: [] };
}

export function PullRequestDialog({ conn, workspaceId, mainBranch, canStart, busy, error, onStartTask, onClearError, onClose }: {
  conn: DaemonConnection;
  workspaceId: string;
  mainBranch: string;
  canStart: boolean;
  busy: boolean;
  error: string | null;
  onStartTask: (pullRequest: NonNullable<CreateTaskInput["pullRequest"]>) => Promise<boolean>;
  onClearError: () => void;
  onClose: () => void;
}) {
  const [requests, setRequests] = useState<OpenPullRequest[] | null>(null);
  const [selected, setSelected] = useState<OpenPullRequest | null>(null);
  const [preview, setPreview] = useState<PullRequestPreview | null>(null);
  const [checks, setChecks] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    daemonApi.listPullRequests(conn, workspaceId)
      .then((result) => { if (!cancelled) setRequests(result); })
      .catch((e: unknown) => { if (!cancelled) setFailure(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
  }, [conn, workspaceId]);

  useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    daemonApi.previewPullRequest(conn, workspaceId, previewInput(selected.number))
      .then((result) => { if (!cancelled) setPreview(result); })
      .catch((e: unknown) => { if (!cancelled) setFailure(e instanceof Error ? e.message : String(e)); });
    daemonApi.resolveGithubEntities(conn, workspaceId, { refs: [{ kind: "pr", number: selected.number }] })
      .then(({ entities }) => { if (!cancelled) setChecks(Object.values(entities)[0]?.meta ?? null); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [conn, workspaceId, selected]);

  const eligible = requests?.filter((pr) => !pr.isCrossRepository && pr.baseRefName === mainBranch);
  // The preview API returns the rendered text, which contains a header for each included review comment.
  const commentCount = preview?.prompt.match(/\n\nComment by [^\n]+ \((?:OWNER|MEMBER|COLLABORATOR)\):\n[^\n]+:\d+\n/g)?.length ?? 0;

  async function start() {
    if (!selected || !preview || !canStart || busy) return;
    if (await onStartTask({ ...previewInput(selected.number), hash: preview.hash })) onClose();
    else setPreview(null);
  }

  function back() {
    setSelected(null);
    setPreview(null);
    setChecks(null);
    setFailure(null);
    onClearError();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-h-[calc(100%-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Start from a GitHub pull request</DialogTitle>
          <DialogDescription>
            {selected ? "Review the text from GitHub before sending it to the agent."
              : `Choose a pull request from this repository that targets ${mainBranch}.`}
          </DialogDescription>
        </DialogHeader>
        {selected ? (
          <div className="grid gap-2">
            <h3 className="font-medium [overflow-wrap:anywhere]">#{selected.number} {preview?.title ?? selected.title}</h3>
            {!preview && !failure && !error && <p role="status" className="text-muted-foreground">Reading pull request...</p>}
            {preview && (<>
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>{commentCount} review {commentCount === 1 ? "comment" : "comments"}</span>
                {checks && <span className={checks === "Checks failed" ? "font-medium text-destructive" : undefined}>{checks}</span>}
              </div>
              <pre aria-label="Text the agent gets" tabIndex={0}
                className="max-h-64 overflow-auto rounded-md border bg-card p-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{preview.prompt}</pre>
            </>)}
          </div>
        ) : eligible?.length ? (
          <ul aria-label="Open pull requests" className="max-h-64 space-y-1 overflow-auto p-1">
            {eligible.map((pr) => <li key={pr.number}>
              <Button type="button" variant="outline" className="h-auto min-h-8 w-full justify-start whitespace-normal text-left [overflow-wrap:anywhere]"
                onClick={() => setSelected(pr)}>#{pr.number} {pr.title}</Button>
            </li>)}
          </ul>
        ) : !failure && (
          <p role="status" className="text-muted-foreground">{eligible ? "No supported open pull requests." : "Loading pull requests..."}</p>
        )}
        {(failure ?? error) && <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">{failure ?? error}</p>}
        <DialogFooter>
          {selected && <Button type="button" variant="ghost" disabled={busy} onClick={back}>Back</Button>}
          <DialogClose asChild><Button type="button" variant="outline" disabled={busy}>Cancel</Button></DialogClose>
          <Button type="button" disabled={!preview || !canStart || busy} onClick={() => void start()}>
            {busy ? "Starting..." : "Start task"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
