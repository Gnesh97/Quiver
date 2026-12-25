import { useEffect, useRef, useState, type ReactNode } from "react";
import type { SkillSummary, Workspace } from "@acp/shared";
import { daemonApi, type DaemonConnection } from "@/api";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { changedSkills, COMMIT_NOTE, groupSkills, markRead, markShown, shownVersions, skillFailure, untrustedSkills, waitingCount, type SeenSkills, type SkillEntry } from "@/lib/skills";
import { useSkills } from "@/state/useSkills";
import { CliSkillRow } from "./CliSkillRow";
import { SkillEditor } from "./SkillEditor";
import { SkillRow } from "./SkillRow";

function Group({ title, note, detail, empty, children }: {
  title: string;
  note: string;
  detail?: string | null;
  /** Said instead of the rows when there are none. */
  empty: string | null;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <div className="px-1">
        <h2 className="flex items-baseline gap-2 text-[13px] font-semibold">
          {title}{detail && <span className="text-xs font-normal text-attention">{detail}</span>}
        </h2>
        <p className="text-xs leading-5 text-pretty text-muted-foreground">{note}</p>
      </div>
      {empty ? <p className="rounded-lg border border-dashed px-3 py-2.5 text-xs leading-5 text-muted-foreground">{empty}</p>
        : <ul className="flex flex-col divide-y rounded-lg border">{children}</ul>}
    </section>
  );
}

/** Asks once for all the skills a repository brought, and shows what is in them. */
function TrustNotice({ skills, changed, onRead, onTrust }: {
  skills: SkillSummary[];
  /** The ones that are no longer what the user was shown. Allowing leaves them out until they are read again. */
  changed: SkillSummary[];
  onRead: (skill: SkillSummary) => void;
  onTrust: () => Promise<string | null>;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function openFolder(dir: string) {
    try {
      await window.acpBridge.openInVsCode(dir);
      setFailure(null);
    } catch (error: unknown) {
      setFailure(skillFailure(error instanceof Error ? error.message : String(error)));
    }
  }

  return (
    <section aria-label="Skills to allow" className="flex flex-col gap-3 rounded-lg border border-attention/40 bg-card p-3">
      <p className="text-[13px] font-medium text-pretty">This project brings its own skills. Read them before you allow them.</p>
      <ul className="flex max-h-72 flex-col gap-3 overflow-y-auto">
        {skills.map((skill) => (
          <li key={skill.dir} className="flex flex-wrap items-start gap-x-4 gap-y-1">
            <div className="min-w-0 flex-1 basis-56">
              <p className="text-[13px] leading-6 [overflow-wrap:anywhere]">{skill.name}</p>
              {changed.includes(skill) && <p role="status" className="text-xs leading-5 text-attention">Changed since you last saw it. Read it and its files again.</p>}
              <ul className="font-mono text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
                {skill.files.map((file) => <li key={file}>{file}</li>)}
              </ul>
            </div>
            <div className="flex flex-wrap gap-1">
              <Button type="button" size="xs" variant="outline" aria-label={`Read ${skill.name} before allowing it`} onClick={() => onRead(skill)}>Read</Button>
              {/* The app shows only SKILL.md. */}
              {skill.files.length > 1 && (
                <Button type="button" size="xs" variant="ghost" aria-label={`Open the files of ${skill.name} in VS Code`} onClick={() => void openFolder(skill.dir)}>
                  Open in VS Code
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {failure && <p role="alert" className="text-xs leading-5 text-failed [overflow-wrap:anywhere]">{failure}</p>}
      <Button type="button" size="sm" className="self-start" disabled={busy || changed.length === skills.length}
        onClick={() => {
          setBusy(true);
          // Still here afterwards: a file is not what was shown, so nothing was allowed for it.
          void onTrust().then((problem) => {
            setFailure(problem ?? "Some skills changed since you last saw them. Read them again.");
            setBusy(false);
          });
        }}>
        {busy ? "Saving..." : "Trust this project's skills"}
      </Button>
    </section>
  );
}

function LoadingRows() {
  return (
    <div role="status" aria-label="Loading skills" className="flex flex-col divide-y rounded-lg border">
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="flex items-center gap-4 px-3 py-3">
          <div className="flex flex-1 flex-col gap-2"><Skeleton className="h-3.5 w-32" /><Skeleton className="h-3 w-3/4" /></div>
          <Skeleton className="h-3.5 w-6" />
        </div>
      ))}
    </div>
  );
}

/** Every skill Quiver knows, by where it lives, and what the agents may use. */
export function SkillsView({ conn, project, revision, seen, onSeen }: {
  conn: DaemonConnection | null;
  project: Workspace | undefined;
  revision: number;
  /** Kept while the app is open: a skill that changes while another view is open was not read either. */
  seen: SeenSkills;
  onSeen: (update: (seen: SeenSkills) => SeenSkills) => void;
}) {
  const workspaceId = project?.id ?? null;
  const { list, failure, loading, reload, change } = useSkills(conn, project?.id ?? "", revision);
  const [open, setOpen] = useState<{ skill: SkillSummary; editable: boolean } | null>(null);
  /** What to do next after a change to the project's files. */
  const [note, setNote] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Counts the changes that took away the button that was pressed; the focus then goes to the top.
  const [refocus, setRefocus] = useState(0);
  useEffect(() => { if (refocus) headingRef.current?.focus(); }, [refocus]);

  const [own, shared, builtin, found] = groupSkills(list?.skills ?? [], list?.cli ?? []);
  const untrusted = untrustedSkills(list?.skills ?? []);
  const waiting = waitingCount(list?.cli ?? []);
  useEffect(() => { if (list) onSeen((prev) => markShown(prev, untrustedSkills(list.skills))); }, [list, onSeen]);

  function toggle(skill: SkillSummary, enabled: boolean) {
    return change(() => daemonApi.setSkillEnabled(conn!, { scope: skill.scope, name: skill.name, workspaceId, enabled }));
  }

  async function remove(skill: SkillSummary) {
    const problem = await change(() => daemonApi.deleteSkill(conn!, { scope: skill.scope, name: skill.name, workspaceId }));
    if (problem) return problem;
    setNote(skill.scope === "project" ? "Commit the deleted files before you start a new task." : null);
    setRefocus((count) => count + 1);
    return null;
  }

  async function save(skill: SkillSummary, skillMd: string) {
    const problem = await change(() => daemonApi.saveSkill(conn!, { scope: skill.scope, name: skill.name, workspaceId, skillMd }));
    if (!problem) setNote(skill.scope === "project" ? COMMIT_NOTE : null);
    return problem;
  }

  const rows = (entries: SkillEntry[]) => entries.map((entry) => (
    <SkillRow key={entry.skill.dir} entry={entry} onOpen={() => setOpen({ skill: entry.skill, editable: entry.editable })}
      onToggle={(enabled) => toggle(entry.skill, enabled)} onDelete={() => remove(entry.skill)} />
  ));

  return (
    <div className="flex flex-1 flex-col gap-6 pb-4">
      <header className="flex flex-wrap items-start gap-x-4 gap-y-2 px-1">
        <div className="min-w-0 flex-1 basis-56">
          <h1 ref={headingRef} tabIndex={-1} className="text-sm font-semibold outline-none">Skills</h1>
          <p className="text-xs leading-5 text-pretty text-muted-foreground">Instructions that agents open when a task calls for them.</p>
        </div>
        {/* What acts on the whole list goes here. */}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={!conn || loading} onClick={() => void reload()}>{loading && list ? "Refreshing..." : "Refresh"}</Button>
        </div>
      </header>

      {failure && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 p-3 text-xs leading-5">
          <p className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">The skills could not be loaded. {failure}</p>
          <Button type="button" size="xs" variant="outline" disabled={loading} onClick={() => void reload()}>Try again</Button>
        </div>
      )}
      {!list ? !failure && <LoadingRows /> : (<>
        {list.warning && <p role="status" className="px-1 text-xs leading-5 text-attention">{list.warning}</p>}
        {project && untrusted.length > 0 && (
          <TrustNotice skills={untrusted} changed={changedSkills(seen, untrusted)} onRead={(skill) => setOpen({ skill, editable: false })}
            onTrust={async () => {
              const problem = await change(() => daemonApi.trustSkills(conn!, project.id, shownVersions(seen, untrusted)));
              if (!problem) setRefocus((count) => count + 1);
              return problem;
            }} />
        )}
        {project && (
          <Group title={own.title} note={`Only for tasks in ${project.name}.`}
            empty={own.rows.length ? null : "No skills yet. Skills in the .quiver/skills folder of this project appear here."}>
            {rows(own.rows)}
          </Group>
        )}
        {note && <p role="status" className="-mt-3 px-1 text-xs leading-5 text-attention">{note}</p>}
        <Group title={shared.title} note="For tasks in every project on this computer."
          empty={shared.rows.length ? null : "No skills yet. Skills you move to Quiver appear here."}>
          {rows(shared.rows)}
        </Group>
        {builtin.rows.length > 0 && (
          <Group title={builtin.title} note="They come with Quiver. You can turn them off." empty={null}>{rows(builtin.rows)}</Group>
        )}
        {found.rows.length > 0 && (
          <Group title={found.title} note="Skills your AI tools already have. Choose what Quiver does with each one."
            detail={waiting > 0 ? `${waiting} waiting for your choice` : null} empty={null}>
            {found.rows.map((entry) => (
              <CliSkillRow key={entry.cli.realPath} entry={entry} onOpen={() => { if (entry.skill) setOpen({ skill: entry.skill, editable: false }); }}
                onChoose={(choice) => change(() => daemonApi.chooseCliSkill(conn!, entry.cli.realPath, choice))}
                onUndo={() => change(() => daemonApi.undoCliSkillMove(conn!, entry.cli.realPath))}
                onToggle={(enabled) => entry.skill ? toggle(entry.skill, enabled) : Promise.resolve(null)} />
            ))}
          </Group>
        )}
      </>)}

      {open && conn && (
        <SkillEditor key={open.skill.dir} conn={conn} workspaceId={workspaceId} skill={open.skill}
          onRead={(hash) => {
            onSeen((prev) => markRead(prev, open.skill, hash));
            if (hash !== open.skill.hash) void reload();
          }}
          onSave={open.editable ? (skillMd) => save(open.skill, skillMd) : undefined} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}
