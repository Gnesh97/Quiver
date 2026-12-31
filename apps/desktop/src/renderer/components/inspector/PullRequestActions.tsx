import { useState } from "react";
import type { FailedCheck } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { viewOnGithub } from "@/lib/github";

/** Nothing is sent to GitHub before the confirmation here. */
export function PullRequestActions({ prUrl, prHeadBranch, canPublish, publishing, busy, onPublish, canGetComments, gettingComments, onGetComments,
  canGetChecks, canFixChecks, onGetChecks, onFixChecks, needsPullRequest }: {
  prUrl: string | null;
  prHeadBranch: string | null;
  canPublish: boolean;
  /** The project is on GitHub but this task has no pull request, so there is nothing to read yet. */
  needsPullRequest: boolean;
  publishing: boolean;
  /** Some task is being published; only one can be at a time. */
  busy: boolean;
  onPublish: () => void;
  canGetComments: boolean;
  gettingComments: boolean;
  onGetComments: (includeOutsiders: boolean) => void;
  canGetChecks: boolean;
  canFixChecks: boolean;
  onGetChecks: () => Promise<FailedCheck[] | null>;
  onFixChecks: (names: string[]) => Promise<boolean>;
}) {
  const [includeOutsiders, setIncludeOutsiders] = useState(false);
  const [open, setOpen] = useState(false);
  const [checks, setChecks] = useState<string[] | null>(null);
  const [selectedChecks, setSelectedChecks] = useState<string[]>([]);
  const [gettingChecks, setGettingChecks] = useState(false);
  const [fixingChecks, setFixingChecks] = useState(false);
  const label = prUrl ? "Update pull request" : "Open draft pull request";

  async function getChecks() {
    setGettingChecks(true);
    setChecks(null);
    setSelectedChecks([]);
    try {
      const result = await onGetChecks();
      if (result) setChecks([...new Set(result.map(({ name }) => name))]);
    } finally {
      setGettingChecks(false);
    }
  }

  async function fixChecks() {
    setFixingChecks(true);
    try {
      if (await onFixChecks(selectedChecks)) {
        setChecks(null);
        setSelectedChecks([]);
      }
    } finally {
      setFixingChecks(false);
    }
  }

  return (<>
    {prUrl && <Button size="sm" type="button" variant="ghost" onClick={() => viewOnGithub(prUrl)}>View pull request</Button>}
    {(canPublish || publishing) && (
      <Button size="sm" type="button" variant="secondary" disabled={busy} onClick={() => setOpen(true)}>
        {publishing ? "Checking and sending..." : label}
      </Button>
    )}
    {needsPullRequest && (
      <p className="w-full text-xs text-muted-foreground">
        Review comments and failed checks show up here once this task has a pull request. Open one when the task is ready, or start a task with From pull request (Quick task, model menu).
      </p>
    )}
    {canGetComments && (<>
      <Button size="sm" type="button" variant="secondary" disabled={gettingComments} onClick={() => onGetComments(includeOutsiders)}>
        {gettingComments ? "Getting comments..." : "Get review comments"}
      </Button>
      <label className="flex w-full items-center justify-end gap-1.5 text-xs text-muted-foreground">
        <input type="checkbox" checked={includeOutsiders} onChange={(event) => setIncludeOutsiders(event.target.checked)} />
        Also from people who are not an owner, member or collaborator
      </label>
    </>)}
    {canGetChecks && (<>
      <Button size="sm" type="button" variant="secondary" disabled={gettingChecks || fixingChecks} onClick={() => void getChecks()}>
        {gettingChecks ? "Getting failed checks..." : "Get failed checks"}
      </Button>
      {checks?.length === 0 && <p role="status" className="w-full text-xs text-muted-foreground">No failed checks.</p>}
      {checks && checks.length > 0 && (
        <fieldset aria-label="Failed checks" className="flex w-full flex-col items-start gap-2" disabled={fixingChecks}>
          {checks.map((name) => (
            <label key={name} className="flex gap-2 text-xs">
              <input type="checkbox" checked={selectedChecks.includes(name)} onChange={({ target }) => {
                const checked = target.checked;
                setSelectedChecks((selected) => checked ? [...selected, name] : selected.filter((check) => check !== name));
              }} />
              <span className="break-all">{name}</span>
            </label>
          ))}
          <Button size="sm" type="button" variant="secondary" disabled={!canFixChecks || fixingChecks || selectedChecks.length === 0}
            onClick={() => void fixChecks()}>
            {fixingChecks ? "Starting fix..." : "Fix selected checks"}
          </Button>
        </fieldset>
      )}
    </>)}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>
            {prUrl ? (prHeadBranch ? <>This sends the task's changes to <code>{prHeadBranch}</code> on GitHub. Others can see them.</>
              : "This sends the task's new changes to GitHub. Others can see them.")
              : "This sends the task's branch to GitHub and opens a draft pull request. Others can see it."}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild><Button type="button" variant="outline">Cancel</Button></DialogClose>
          <Button type="button" onClick={() => { setOpen(false); onPublish(); }}>{label}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>);
}
