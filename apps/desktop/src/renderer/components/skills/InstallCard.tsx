import { useEffect, useRef, useState } from "react";
import { FileX, TriangleAlert } from "lucide-react";
import type { SkillInstallRequest, Workspace } from "@acp/shared";
import { daemonApi, RequestError, type DaemonConnection } from "@/api";
import { Button } from "@/components/ui/button";
import { SkeletonLines } from "@/components/ui/skeleton";
import { existsText, fileSize, filesRead, installedText, NOT_TEXT, scopeChoices, scriptsNote, unreadableNote, type FileText, type InstallScope } from "@/lib/skill-install";
import { skillFailure } from "@/lib/skills";
import { cn } from "@/lib/utils";
import type { SkillInstalls } from "@/state/useSkillInstalls";
import { ScopePicker } from "./ScopePicker";

/** The text of every file, read one after the other, so that a file that cannot be shown is known before the approval. */
function useFileTexts(conn: DaemonConnection, request: SkillInstallRequest): { texts: Record<string, FileText>; retry: () => void } {
  const [texts, setTexts] = useState<Record<string, FileText>>({});
  // A request never changes what it holds.
  const { id } = request;
  const requestRef = useRef(request);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setTexts({});
    void (async () => {
      const { files } = requestRef.current;
      for (const { path } of files) {
        // The service sends this one along.
        if (path === "SKILL.md") continue;
        let result: FileText;
        try {
          result = { text: (await daemonApi.readInstallFile(conn, id, path)).text };
        } catch (error: unknown) {
          result = error instanceof RequestError && error.status === 400 ? { notText: true }
            : { failure: skillFailure(error instanceof Error ? error.message : String(error)) };
        }
        if (cancelled) return;
        // The next ones would fail the same way.
        if ("failure" in result) return setTexts((prev) => ({ ...Object.fromEntries(files.map((file) => [file.path, result])), ...prev }));
        setTexts((prev) => ({ ...prev, [path]: result }));
      }
    })();
    return () => { cancelled = true; };
  }, [conn, id, attempt]);
  return { texts: { ...texts, "SKILL.md": { text: request.preview } }, retry: () => setAttempt((count) => count + 1) };
}

function FileBrowser({ request, texts }: { request: SkillInstallRequest; texts: Record<string, FileText> }) {
  const [open, setOpen] = useState("SKILL.md");
  const file = texts[open];
  return (
    <div className="@container">
      <div className="grid overflow-hidden rounded-md border @md:grid-cols-[3fr_5fr]">
        <ul aria-label={`Files of ${request.name}`} className="flex max-h-28 flex-col overflow-y-auto border-b p-1 @md:max-h-56 @md:border-r @md:border-b-0">
          {request.files.map(({ path, bytes }) => {
            const text = texts[path];
            return (
              <li key={path}>
                <button type="button" aria-pressed={path === open} onClick={() => setOpen(path)}
                  className={cn("flex w-full items-baseline justify-between gap-x-2 rounded-sm px-2 py-1 text-left text-xs leading-5 hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring", path === open && "bg-accent")}>
                  <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{path}</span>
                  <span className={cn("shrink-0 tabular-nums", text && "notText" in text ? "text-attention" : "text-subtle-foreground")}>
                    {text && "notText" in text ? "Not text" : fileSize(bytes)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        <div className="h-56 min-w-0 bg-background">
          {!file ? <SkeletonLines label={`Loading ${open}`} className="p-3" />
            : "text" in file ? file.text.trim() === "" ? <p className="p-3 text-xs leading-5 text-muted-foreground">This file is empty.</p> : (
              <pre key={open} tabIndex={0} aria-label={`Text of ${open}`}
                className="h-full overflow-y-auto p-3 font-mono text-xs leading-5 whitespace-pre-wrap [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">{file.text}</pre>
            ) : (
              <p role="status" className={cn("flex items-start gap-2 p-3 text-xs leading-5", "notText" in file ? "text-attention" : "text-failed")}>
                {"notText" in file && <FileX aria-hidden="true" className="mt-0.5 size-4 shrink-0" />}
                {"notText" in file ? NOT_TEXT : file.failure}
              </p>
            )}
        </div>
      </div>
    </div>
  );
}

/** A skill from GitHub that waits for the user, with all that is in it. The same card is shown in Skills and in the chat that asked. */
export function InstallCard({ conn, request, installs, workspaces, openWorkspaceId, onGone }: {
  conn: DaemonConnection;
  request: SkillInstallRequest;
  installs: SkillInstalls;
  workspaces: Workspace[];
  openWorkspaceId: string;
  /** The card had the focus and is no longer there. */
  onGone: () => void;
}) {
  const result = request.status === "installed" ? installs.results[request.id] : undefined;
  return result ? <InstalledCard result={result} onClose={() => { installs.close(request.id); onGone(); }} />
    : <PendingCard conn={conn} request={request} installs={installs} workspaces={workspaces} openWorkspaceId={openWorkspaceId} onGone={onGone} />;
}

function InstalledCard({ result, onClose }: { result: SkillInstalls["results"][string]; onClose: () => void }) {
  const { title, next } = installedText(result);
  const closeRef = useRef<HTMLButtonElement>(null);
  // It took the place of the button that was pressed.
  useEffect(() => { if (document.activeElement === document.body) closeRef.current?.focus(); }, []);
  return (
    <section aria-label={title} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border bg-card p-3">
      <div role="status" className="min-w-0 flex-1 basis-56">
        <p className="text-[13px] leading-5 font-medium [overflow-wrap:anywhere]">{title}</p>
        {next && <p className="text-xs leading-5 text-attention">{next}</p>}
      </div>
      <Button ref={closeRef} type="button" size="sm" variant="outline" onClick={onClose}>Close</Button>
    </section>
  );
}

function PendingCard({ conn, request, installs, workspaces, openWorkspaceId, onGone }: Parameters<typeof InstallCard>[0]) {
  const { texts, retry } = useFileTexts(conn, request);
  const [scope, setScope] = useState<InstallScope>("global");
  const [busy, setBusy] = useState<"install" | "dismiss" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  /** A skill has the name already: the user decides whether it goes. */
  const [exists, setExists] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  const acted = useRef(false);
  // The pressed button was disabled or replaced, so the focus goes to the choice that changes nothing.
  useEffect(() => {
    if (!busy && acted.current && document.activeElement === document.body) actionsRef.current?.querySelector<HTMLElement>("[data-safe]")?.focus();
  }, [busy]);

  async function install(replace: boolean) {
    acted.current = true;
    setBusy("install");
    setFailure(null);
    const problem = await installs.approve(request, scope, replace);
    // Installed: another card is in this place now.
    if (!problem) return;
    setExists(problem.exists);
    setFailure(problem.exists ? null : problem.failure);
    setBusy(null);
  }

  async function dismiss() {
    acted.current = true;
    setBusy("dismiss");
    const problem = await installs.dismiss(request.id);
    if (!problem) return onGone();
    setFailure(problem);
    setBusy(null);
  }

  const reading = filesRead(request.files, texts);
  const scripts = scriptsNote(request);
  const unreadable = unreadableNote(request.files.filter(({ path }) => texts[path] && "notText" in texts[path]).map(({ path }) => path));
  const choices = scopeChoices(request.workspaceId, workspaces, openWorkspaceId);
  const titleId = `install-${request.id}`;
  const titleRef = useRef<HTMLHeadingElement>(null);

  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-3 rounded-lg border border-attention/40 bg-card p-3">
      <div className="flex flex-col gap-1">
        <h3 ref={titleRef} id={titleId} tabIndex={-1} className="text-[13px] leading-5 font-semibold outline-none [overflow-wrap:anywhere]">Install {request.name}?</h3>
        <p className="text-xs leading-5 text-pretty text-muted-foreground [overflow-wrap:anywhere]">{request.description}</p>
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-xs leading-5">
        <dt className="text-subtle-foreground">From</dt><dd className="select-text [overflow-wrap:anywhere]">{request.sourceUrl}</dd>
        <dt className="text-subtle-foreground">Commit</dt><dd className="font-mono select-text [overflow-wrap:anywhere]">{request.commit}</dd>
      </dl>
      {(scripts || unreadable) && (
        <div className="flex flex-col gap-1 text-[13px] leading-5 text-attention">
          {[scripts, unreadable].map((note) => note && (
            <p key={note} className="flex items-start gap-2 [overflow-wrap:anywhere]"><TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />{note}</p>
          ))}
        </div>
      )}
      <FileBrowser request={request} texts={texts} />
      {reading === "failed" && (
        <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-5 text-failed">
          <p>Some files could not be read, so the skill cannot be installed yet.</p>
          <Button type="button" size="xs" variant="outline" className="text-foreground" disabled={busy !== null}
            // The button goes away while the files are read again.
            onClick={() => { retry(); titleRef.current?.focus(); }}>Try again</Button>
        </div>
      )}
      <ScopePicker name={titleId} choices={choices} value={scope} disabled={busy !== null}
        onChange={(value) => { setScope(value); setExists(false); setFailure(null); }} />
      {failure && <p role="alert" className="text-xs leading-5 text-failed [overflow-wrap:anywhere]">{failure}</p>}
      {exists && (
        <p role="alert" className="text-[13px] leading-5 text-attention [overflow-wrap:anywhere]">{existsText(request.name, scope)}</p>
      )}
      <div ref={actionsRef} className="flex flex-wrap items-center gap-2"
        // The second click of a double click is not a decision.
        onClickCapture={(event) => { if (event.detail > 1) event.stopPropagation(); }}>
        {exists ? (<>
          <Button type="button" size="sm" variant="destructive" disabled={busy !== null || reading !== "read"} onClick={() => void install(true)}>
            {reading === "reading" ? "Checking files..." : busy === "install" ? "Replacing..." : "Replace skill"}
          </Button>
          <Button type="button" size="sm" variant="outline" data-safe disabled={busy !== null} onClick={() => setExists(false)}>Keep the old one</Button>
        </>) : (<>
          <Button type="button" size="sm" disabled={busy !== null || reading !== "read"} onClick={() => void install(false)}>
            {reading === "reading" ? "Checking files..." : busy === "install" ? "Installing..." : "Install"}
          </Button>
          <Button type="button" size="sm" variant="ghost" data-safe disabled={busy !== null} onClick={() => void dismiss()}>
            {busy === "dismiss" ? "Dismissing..." : "Dismiss"}
          </Button>
        </>)}
      </div>
    </section>
  );
}
