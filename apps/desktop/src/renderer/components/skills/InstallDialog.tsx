import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { Workspace } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { field } from "@/lib/field";
import { scopeChoices, type InstallScope } from "@/lib/skill-install";
import { cn } from "@/lib/utils";
import { ScopePicker } from "./ScopePicker";

/** Where a new skill comes from: a link, or a folder or file that was picked. */
export type InstallSource = { kind: "github" } | { kind: "local"; path: string };

interface InstallProps {
  source: InstallSource | null;
  project: Workspace | undefined;
  /** These resolve to what went wrong, or null. */
  onDownload: (url: string) => Promise<string | null>;
  onImport: (path: string, scope: InstallScope) => Promise<string | null>;
  onClose: () => void;
  onClosed: () => void;
}

export function InstallDialog({ source, onClosed, ...props }: InstallProps) {
  // Keep the source visible while Radix finishes the exit animation.
  const [lastSource, setLastSource] = useState(source);
  if (source && source !== lastSource) setLastSource(source);
  return (
    <Dialog open={source !== null} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      {lastSource && <InstallForm {...props} source={lastSource} open={source !== null} onClosed={() => {
        setLastSource(null);
        onClosed();
      }} />}
    </Dialog>
  );
}

function InstallForm({ source, project, onDownload, onImport, onClose, onClosed, open }: Omit<InstallProps, "source"> & {
  source: InstallSource;
  open: boolean;
}) {
  const github = source.kind === "github";
  const [url, setUrl] = useState("");
  const [scope, setScope] = useState<InstallScope>("global");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const openRef = useRef(true);
  useLayoutEffect(() => {
    openRef.current = open;
    return () => { openRef.current = false; };
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || (github && !url.trim())) return;
    setBusy(true);
    setFailure(null);
    const problem = await (github ? onDownload(url.trim()) : onImport(source.path, scope));
    // Closed meanwhile: another dialog may be open now.
    if (!openRef.current) return;
    setBusy(false);
    if (problem) setFailure(problem);
    else onClose();
  }

  return (
    // A download goes on without the dialog; a copy is over in a moment.
    <DialogContent showCloseButton={false} className="max-h-[calc(100%-2rem)] overflow-y-auto sm:max-w-xl"
      onEscapeKeyDown={(event) => { if (busy && !github) event.preventDefault(); }}
      onInteractOutside={(event) => { if (busy && !github) event.preventDefault(); }}
      onCloseAutoFocus={(event) => { event.preventDefault(); onClosed(); }}>
        <form inert={!open} onSubmit={(event) => void submit(event)} className="contents">
          <DialogHeader>
            <DialogTitle>{github ? "Add a skill from GitHub" : "Add a skill from this computer"}</DialogTitle>
            <DialogDescription>
              {github ? "Quiver downloads it so that you can read every file. Nothing is installed until you approve it."
                : "Quiver copies the files and leaves the original where it is. If there are scripts, Quiver never runs them; an agent may if you let it."}
            </DialogDescription>
          </DialogHeader>
          {source.kind === "github" ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="skill-link" className="text-xs font-medium">Link to the skill</label>
              <input id="skill-link" value={url} readOnly={busy} autoComplete="off" spellCheck={false} placeholder="https://github.com/owner/repository/tree/main/skills/name"
                aria-invalid={Boolean(failure)} aria-describedby={failure ? "install-failure skill-link-help" : "skill-link-help"} className={cn(field, "aria-invalid:border-destructive")}
                onChange={(event) => { setUrl(event.target.value); setFailure(null); }} />
              <p id="skill-link-help" className="text-xs leading-5 text-muted-foreground">The folder that holds SKILL.md, or that file itself.</p>
            </div>
          ) : (<>
            <p className="rounded-md border bg-background px-2.5 py-1.5 font-mono text-xs leading-5 [overflow-wrap:anywhere]">{source.path}</p>
            <ScopePicker name="skill-scope" choices={scopeChoices(project?.id ?? null, project ? [project] : [], project?.id ?? "")}
              value={scope} disabled={busy} onChange={(value) => { setScope(value); setFailure(null); }} />
          </>)}
          {failure && <p id="install-failure" role="alert" className="text-xs leading-5 text-failed [overflow-wrap:anywhere]">{failure}</p>}
          {busy && github && <p role="status" className="text-xs leading-5 text-muted-foreground">This can take up to two minutes. You can close this window; the skill then appears on the Skills page.</p>}
          <DialogFooter>
            <DialogClose asChild><Button type="button" variant="outline" disabled={busy && !github}>{busy && github ? "Close" : "Cancel"}</Button></DialogClose>
            <Button type="submit" disabled={busy || (github && !url.trim())}>
              {github ? busy ? "Downloading..." : "Download and review" : busy ? "Adding..." : "Add skill"}
            </Button>
          </DialogFooter>
        </form>
    </DialogContent>
  );
}
