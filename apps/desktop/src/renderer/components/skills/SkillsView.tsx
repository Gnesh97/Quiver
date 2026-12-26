import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import type { SkillSummary, Workspace } from "@acp/shared";
import { daemonApi, type DaemonConnection } from "@/api";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { COMMIT_NOTE, folderName, groupSkills, markRead, readState, readVersions, skillFailure, untrustedSkills, waitingCount, type SeenSkills, type SkillEntry } from "@/lib/skills";
import { importFailure, openInstalls, SCRIPTS_NOTE, type InstallScope } from "@/lib/skill-install";
import { cn } from "@/lib/utils";
import type { SkillInstalls } from "@/state/useSkillInstalls";
import { useSkills } from "@/state/useSkills";
import { CliSkillRow } from "./CliSkillRow";
import { InstallCard } from "./InstallCard";
import { InstallDialog, type InstallSource } from "./InstallDialog";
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

/** Asks for the skills a repository brought, and shows what is in them. Only the ones that were read are allowed. */
function TrustNotice({ skills, seen, onRead, onTrust }: {
  skills: SkillSummary[];
  seen: SeenSkills;
  onRead: (skill: SkillSummary) => void;
  onTrust: () => Promise<string | null>;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const read = readVersions(seen, skills).length;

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
              <p role="status" className={cn("text-xs leading-5", readState(seen, skill) === "changed" ? "text-attention" : "text-muted-foreground")}>
                {{ unread: "Not read yet", read: "You have read it", changed: "Changed since you read it. Read it and its files again." }[readState(seen, skill)]}
              </p>
              {skill.hasScripts && (
                <p className="flex items-start gap-1.5 text-xs leading-5 text-attention"><TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />{SCRIPTS_NOTE}</p>
              )}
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
      {read < skills.length && <p className="text-xs leading-5 text-pretty text-muted-foreground">Only skills you have opened with Read are allowed. The others stay off.</p>}
      <Button type="button" size="sm" className="self-start" disabled={busy || read === 0}
        onClick={() => {
          setBusy(true);
          // A skill that is still here afterwards was not read in this version, and says so itself.
          void onTrust().then((problem) => {
            setFailure(problem);
            setBusy(false);
          });
        }}>
        {busy ? "Saving..." : read === 0 || read === skills.length ? "Trust this project's skills" : `Trust the ${read === 1 ? "skill" : `${read} skills`} you read`}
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
export function SkillsView({ conn, project, workspaces, revision, onRefresh, installs, seen, onSeen }: {
  conn: DaemonConnection | null;
  project: Workspace | undefined;
  workspaces: Workspace[];
  revision: number;
  /** Changes `revision`, so that the composer reads the skills again too. */
  onRefresh: () => void;
  installs: SkillInstalls;
  /** What was read. Kept while the app is open, so that leaving this view does not ask for it again. */
  seen: SeenSkills;
  onSeen: (update: (seen: SeenSkills) => SeenSkills) => void;
}) {
  const workspaceId = project?.id ?? null;
  const { list, failure, loading, change } = useSkills(conn, project?.id ?? "", revision);
  const [open, setOpen] = useState<{ skill: SkillSummary; editable: boolean } | null>(null);
  /** What to do next after a change to the project's files. */
  const [note, setNote] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Counts the changes that took away the button that was pressed; the focus then goes to the top.
  const [refocus, setRefocus] = useState(0);
  useEffect(() => { if (refocus) headingRef.current?.focus(); }, [refocus]);

  const [adding, setAdding] = useState<InstallSource | null>(null);
  const addingRef = useRef<InstallSource | null>(null);
  addingRef.current = adding;
  // Leaving the page closes the dialog too.
  useEffect(() => () => { addingRef.current = null; }, []);
  const addRef = useRef<HTMLButtonElement>(null);
  /** The request whose card gets the focus once it is there. */
  const [arrived, setArrived] = useState<string | null>(null);
  const waitingInstalls = openInstalls(installs.requests, installs.results);
  useEffect(() => {
    if (!arrived || adding) return;
    document.getElementById(`install-${arrived}`)?.focus();
    setArrived(null);
  }, [arrived, adding]);

  const [own, shared, builtin, found] = groupSkills(list?.skills ?? [], list?.cli ?? []);
  const untrusted = untrustedSkills(list?.skills ?? []);
  const waiting = waitingCount(list?.cli ?? []);

  function toggle(skill: SkillSummary, enabled: boolean) {
    return change(() => daemonApi.setSkillEnabled(conn!, { scope: skill.scope, name: skill.name, workspaceId, enabled }));
  }

  async function remove(skill: SkillSummary) {
    const problem = await change(() => daemonApi.deleteSkill(conn!, { scope: skill.scope, name: skill.name, workspaceId, folder: folderName(skill.dir) }));
    if (problem) return problem;
    setNote(skill.scope === "project" ? "Commit the deleted files before you start a new task." : null);
    setRefocus((count) => count + 1);
    return null;
  }

  async function save(skill: SkillSummary, skillMd: string, version: string) {
    const problem = await change(() => daemonApi.saveSkill(conn!, { scope: skill.scope, name: skill.name, workspaceId, folder: folderName(skill.dir), skillMd, version }));
    if (!problem) setNote(skill.scope === "project" ? COMMIT_NOTE : null);
    return problem;
  }

  async function pickLocal(pick: () => Promise<string | null>) {
    try {
      const path = await pick();
      if (path) setAdding({ kind: "local", path });
    } catch (error: unknown) {
      toast.error("The skill could not be opened", { description: skillFailure(error instanceof Error ? error.message : String(error)), duration: Infinity, closeButton: true });
    }
  }

  async function download(url: string): Promise<string | null> {
    const from = addingRef.current;
    const answer = await installs.propose(url, workspaceId);
    const closed = addingRef.current !== from;
    if ("failure" in answer) {
      // Nobody would see it in a dialog that was closed.
      if (closed) toast.error("The skill could not be downloaded", { description: answer.failure, duration: Infinity, closeButton: true });
      return answer.failure;
    }
    if (!closed) setArrived(answer.id);
    return null;
  }

  async function importLocal(path: string, scope: InstallScope): Promise<string | null> {
    const problem = await change(() => daemonApi.importSkill(conn!, path, scope, workspaceId));
    if (problem) return importFailure(problem);
    setNote(scope === "project" ? COMMIT_NOTE : null);
    return null;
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
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={!conn || loading} onClick={onRefresh}>{loading && list ? "Refreshing..." : "Refresh"}</Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button ref={addRef} type="button" size="sm" disabled={!conn}>Add skill<ChevronDown aria-hidden="true" data-icon="inline-end" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem onSelect={() => setAdding({ kind: "github" })}>Add from GitHub</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void pickLocal(() => window.acpBridge.selectFolder())}>Add from folder</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void pickLocal(() => window.acpBridge.selectSkillFile())}>Add from file</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      {installs.downloading && !adding && <p role="status" className="px-1 text-xs leading-5 text-muted-foreground">Downloading a skill from GitHub...</p>}
      {conn && waitingInstalls.length > 0 && (
        <section aria-label="Skills to install" className="flex flex-col gap-3">
          {waitingInstalls.map((request) => (
            <InstallCard key={request.id} conn={conn} request={request} installs={installs} workspaces={workspaces} openWorkspaceId={workspaceId ?? ""}
              onGone={() => setRefocus((count) => count + 1)} />
          ))}
        </section>
      )}

      {failure && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 p-3 text-xs leading-5">
          <p className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">The skills could not be loaded. {failure}</p>
          <Button type="button" size="xs" variant="outline" disabled={loading} onClick={onRefresh}>Try again</Button>
        </div>
      )}
      {!list ? !failure && <LoadingRows /> : (<>
        {list.warning && <p role="status" className="px-1 text-xs leading-5 text-attention">{list.warning}</p>}
        {project && untrusted.length > 0 && (
          <TrustNotice skills={untrusted} seen={seen} onRead={(skill) => setOpen({ skill, editable: false })}
            onTrust={async () => {
              const problem = await change(() => daemonApi.trustSkills(conn!, project.id, readVersions(seen, untrusted)));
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
          empty={shared.rows.length ? null : "No skills yet. Add one, or move one from your AI tools."}>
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

      {adding && conn && (
        <InstallDialog source={adding} project={project} onDownload={download} onImport={importLocal}
          onClose={() => { setAdding(null); addRef.current?.focus(); }} />
      )}
      {open && conn && (
        <SkillEditor key={open.skill.dir} conn={conn} workspaceId={workspaceId} skill={open.skill}
          onRead={(hash) => {
            onSeen((prev) => markRead(prev, open.skill, hash));
            if (hash !== open.skill.hash) onRefresh();
          }}
          onSave={open.editable ? (skillMd, version) => save(open.skill, skillMd, version) : undefined} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}
