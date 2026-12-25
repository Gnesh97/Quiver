import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { viewOnGithub } from "@/lib/github";

/** Nothing is sent to GitHub before the confirmation here. */
export function PullRequestActions({ prUrl, canPublish, publishing, busy, onPublish, canGetComments, gettingComments, onGetComments }: {
  prUrl: string | null;
  canPublish: boolean;
  publishing: boolean;
  /** Some task is being published; only one can be at a time. */
  busy: boolean;
  onPublish: () => void;
  canGetComments: boolean;
  gettingComments: boolean;
  onGetComments: (includeOutsiders: boolean) => void;
}) {
  const [includeOutsiders, setIncludeOutsiders] = useState(false);
  const [open, setOpen] = useState(false);
  const label = prUrl ? "Update pull request" : "Open draft pull request";
  return (<>
    {prUrl && <Button size="sm" type="button" variant="ghost" onClick={() => viewOnGithub(prUrl)}>View pull request</Button>}
    {(canPublish || publishing) && (
      <Button size="sm" type="button" variant="secondary" disabled={busy} onClick={() => setOpen(true)}>
        {publishing ? "Checking and sending..." : label}
      </Button>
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
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>
            {prUrl ? "This sends the task's new changes to GitHub. Others can see them."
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
