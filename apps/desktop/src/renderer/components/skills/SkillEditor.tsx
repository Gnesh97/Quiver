import { useEffect, useRef, useState } from "react";
import type { SkillSummary } from "@acp/shared";
import { daemonApi, type DaemonConnection } from "@/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SkeletonLines } from "@/components/ui/skeleton";
import { field } from "@/lib/field";
import { folderName, keepLineEnds, skillFailure } from "@/lib/skills";
import { cn } from "@/lib/utils";

/** The text of a skill: to read, or to change when `onSave` is given. */
export function SkillEditor({ conn, workspaceId, skill, onRead, onSave, onClose }: {
  conn: DaemonConnection;
  workspaceId: string | null;
  skill: SkillSummary;
  /** The text is on the screen; `hash` names the version of the skill that it is from. */
  onRead?: (hash: string) => void;
  /** `version` is the one that was read. Resolves to what the service found wrong, or null once it is saved. */
  onSave?: (skillMd: string, version: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const { scope, name } = skill;
  const folder = folderName(skill.dir);
  const [original, setOriginal] = useState<string | null>(null);
  const [version, setVersion] = useState("");
  const [text, setText] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const readRef = useRef(onRead);
  readRef.current = onRead;
  const changed = original !== null && keepLineEnds(original, text) !== original;

  useEffect(() => {
    let cancelled = false;
    daemonApi.readSkill(conn, { scope, name, workspaceId, folder })
      .then(({ skillMd, hash, version: read }) => {
        if (cancelled) return;
        setOriginal(skillMd);
        setVersion(read);
        setText(skillMd);
        readRef.current?.(hash);
      })
      .catch((error: unknown) => {
        if (!cancelled) setFailure(skillFailure(error instanceof Error ? error.message : String(error)));
      });
    return () => { cancelled = true; };
  }, [conn, scope, name, workspaceId, folder]);

  function close() {
    if (saving) return;
    // What was typed is not thrown away by a stray click or key.
    if (changed) setLeaving(true);
    else onClose();
  }

  async function save() {
    if (!onSave || original === null) return;
    setSaving(true);
    setFailure(null);
    const problem = await onSave(keepLineEnds(original, text), version);
    setSaving(false);
    if (problem) setFailure(problem);
    else onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent showCloseButton={false} data-unsaved={changed || undefined} className="max-h-[calc(100%-2rem)] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="leading-5 [overflow-wrap:anywhere]">{onSave ? `Edit ${name}` : name}</DialogTitle>
          <DialogDescription>
            {onSave ? "The description tells an agent when to open this skill. Quiver checks the text before it is saved." : "This is what an agent reads when it opens this skill."}
          </DialogDescription>
        </DialogHeader>
        {original !== null ? (
          <textarea aria-label={`Text of ${name}`} value={text} readOnly={!onSave || saving} spellCheck={false}
            aria-invalid={Boolean(failure)} aria-describedby={failure ? "skill-failure" : undefined}
            onChange={(event) => { setText(event.target.value); setLeaving(false); }}
            className={cn(field, "h-[55vh] min-h-40 resize-none font-mono text-xs leading-5")} />
        ) : !failure && <SkeletonLines label="Loading the skill" className="h-[55vh] min-h-40 pt-2" />}
        {failure && <p id="skill-failure" role="alert" className="text-xs leading-5 text-failed [overflow-wrap:anywhere]">{failure}</p>}
        <DialogFooter className="sm:items-center">
          {leaving ? (<>
            <p role="alert" className="mr-auto text-muted-foreground">Your changes are not saved.</p>
            <Button type="button" variant="outline" onClick={() => setLeaving(false)}>Keep editing</Button>
            <Button type="button" variant="destructive" onClick={onClose}>Discard changes</Button>
          </>) : onSave ? (<>
            <Button type="button" variant="outline" disabled={saving} onClick={close}>Cancel</Button>
            <Button type="button" disabled={!changed || saving} onClick={() => void save()}>{saving ? "Saving..." : "Save"}</Button>
          </>) : <Button type="button" variant="outline" onClick={onClose}>Close</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
