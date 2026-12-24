import { useEffect, useRef, useState } from "react";
import type { CreateTaskInput, DryRunPreview, ProviderState, Task, TaskRun, Workspace } from "@acp/shared";
import { CLI_HELP, isCliFound, setupState } from "../lib/setup";
import { DryRunCard } from "./DryRunCard";
import { Button } from "@/components/ui/button";
import { field } from "@/lib/field";

const FIRST_PROMPT = "Give me a short tour of this repository: what it does, how it is laid out, and the three most likely sources of bugs.";

export interface SetupWizardProps {
  providers: ProviderState[];
  workspaces: Workspace[];
  workspaceId: string;
  tasks: Task[];
  /** Detail of the task selected in the app; the started task is selected. */
  detail: { task: Task; runs: TaskRun[] } | null;
  error: string | null;
  starting: boolean;
  onClearError: () => void;
  onCheckHealth: () => Promise<void>;
  onAddWorkspace: () => Promise<void>;
  onPreview: (input: CreateTaskInput) => Promise<DryRunPreview | null>;
  /** Resolves to the new task's id, or null when it did not start. */
  onStart: (input: CreateTaskInput) => Promise<string | null>;
  onClose: () => void;
}

const button = "rounded-md border border-border px-3 py-1.5 text-foreground hover:bg-secondary disabled:opacity-40";

const STEP_HEADING = { detect: "setup-clis", workspace: "setup-workspace", task: "setup-task", done: "setup-task" } as const;

export function SetupWizard(props: SetupWizardProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const [prompt, setPrompt] = useState(FIRST_PROMPT);
  const [preview, setPreview] = useState<{ input: CreateTaskInput; result: DryRunPreview } | null>(null);
  const [startedId, setStartedId] = useState<string | null>(null);
  const [busy, setBusy] = useState<"health" | "workspace" | "preview" | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const input: CreateTaskInput = { workspaceId: props.workspaceId, prompt: prompt.trim(), profile: "cross_review" };
  const current = preview && preview.input.workspaceId === input.workspaceId && preview.input.prompt === input.prompt ? preview : null;
  const { step, blocker } = setupState({
    providers: props.providers, workspaces: props.workspaces, preview: current?.result ?? null, started: startedId !== null
  });
  const workspace = props.workspaces.find((entry) => entry.id === props.workspaceId);
  const task = props.tasks.find((entry) => entry.id === startedId);
  const run = props.detail?.task.id === startedId ? props.detail?.runs.at(-1) : undefined;
  const login = run?.errorClass === "auth" ? CLI_HELP[run.provider]?.login : undefined;

  // A control that is disabled or removed drops the focus out of the dialog.
  useEffect(() => {
    const dialog = dialogRef.current;
    const focused = document.activeElement;
    if (!dialog || busy || props.starting || (focused !== dialog && dialog.contains(focused))) return;
    const trigger = triggerRef.current;
    triggerRef.current = null;
    if (trigger?.isConnected && !trigger.matches(":disabled")) trigger.focus();
    else dialog.querySelector<HTMLElement>(`#${STEP_HEADING[step]}`)?.focus();
  }, [step, busy, current, props.starting]);

  async function during(kind: NonNullable<typeof busy>, action: () => Promise<void>) {
    triggerRef.current = document.activeElement as HTMLElement | null;
    setBusy(kind);
    try {
      await action();
    } finally {
      setBusy(null);
    }
  }

  const runPreview = () => during("preview", async () => {
    const result = await props.onPreview(input);
    setPreview(result && { input, result });
  });

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="setup-title"
      className="m-auto max-h-[90vh] w-11/12 max-w-2xl overflow-auto rounded-lg border border-border bg-background p-5 text-sm text-foreground shadow-2xl backdrop:bg-black/70"
      onCancel={(event) => { event.preventDefault(); props.onClose(); }}
    >
      <div className="flex items-center justify-between gap-3">
        <h2 id="setup-title" className="text-base font-semibold text-foreground">Set up ACP cockpit</h2>
        <Button size="sm" variant="ghost" type="button" onClick={props.onClose}>Close</Button>
      </div>

      {props.error && (
        <p role="alert" className="mt-3 break-all rounded-md border border-failed/40 bg-failed/10 px-3 py-2 text-failed">{props.error}</p>
      )}

      <section className="mt-4" aria-labelledby="setup-clis">
        <div className="flex items-center justify-between gap-2">
          <h3 id="setup-clis" tabIndex={-1} className="font-medium text-foreground">1. Coding CLIs</h3>
          <Button size="sm" variant="outline" type="button" disabled={busy !== null} onClick={() => during("health", props.onCheckHealth)}>
            {busy === "health" ? "Checking..." : "Check again"}
          </Button>
        </div>
        <ul className="mt-2 space-y-1.5">
          {props.providers.filter((provider) => provider.enabled).map((provider) => (
            <li key={provider.membershipId} className="rounded-md border border-border px-3 py-2">
              <div className="flex justify-between gap-2">
                <span>{provider.label}</span>
                {isCliFound(provider) ? <span className="text-ready">Found</span>
                  : provider.healthStatus === "unknown" ? <span className="text-muted-foreground">Checking...</span>
                  : <span className="text-attention">Not found</span>}
              </div>
              {provider.healthStatus === "unavailable" && (
                // The daemon keeps the PATH it was started with.
                <p className="mt-1 text-xs text-muted-foreground">Just installed it? Open Settings, choose Stop background service and quit, then open the app again.</p>
              )}
              {provider.healthStatus === "unavailable" && CLI_HELP[provider.adapter] && (
                <p className="mt-1 text-xs text-muted-foreground">
                  Install: <code className="select-all break-all text-foreground">{CLI_HELP[provider.adapter]!.install}</code>
                </p>
              )}
            </li>
          ))}
        </ul>
        {step === "detect" && <p role="status" className="mt-2 text-attention">{blocker}</p>}
      </section>

      <section className="mt-4 border-t border-border pt-4" aria-labelledby="setup-workspace">
        <h3 id="setup-workspace" tabIndex={-1} className="font-medium text-foreground">2. Repository</h3>
        <p className="mt-2 break-all text-muted-foreground">
          {workspace ? `${workspace.name} (${workspace.rootPath})` : "Choose a local git repository. Tasks run in separate worktrees of it."}
        </p>
        {step !== "done" && (
          <Button size="sm" variant="outline" type="button" className="mt-2 self-start" disabled={step === "detect" || busy !== null || props.starting}
            onClick={() => during("workspace", props.onAddWorkspace)}>
            {busy === "workspace" ? "Adding..." : workspace ? "Choose another folder..." : "Choose folder..."}
          </Button>
        )}
      </section>

      <section className="mt-4 border-t border-border pt-4" aria-labelledby="setup-task">
        <h3 id="setup-task" tabIndex={-1} className="font-medium text-foreground">3. First task (read-only)</h3>
        {(step === "detect" || step === "workspace") && <p className="mt-2 text-muted-foreground">Available after steps 1 and 2.</p>}
        {step === "task" && (
          <div className="mt-2 space-y-2">
            <textarea
              aria-label="First task prompt"
              className={`min-h-20 resize-y ${field}`}
              value={prompt}
              disabled={busy !== null || props.starting}
              onChange={(event) => { setPrompt(event.target.value); props.onClearError(); }}
            />
            {blocker && <p role="status" className="text-attention">{blocker}</p>}
            {(!current || blocker) && (
              <Button size="sm" variant="outline" type="button" disabled={!input.workspaceId || !input.prompt || busy !== null} onClick={runPreview}>
                {busy === "preview" ? "Previewing..." : blocker ? "Check again" : "Preview"}
              </Button>
            )}
            {current && !blocker && (
              <DryRunCard
                preview={current.result}
                starting={props.starting}
                onCancel={() => { setPreview(null); props.onClearError(); }}
                onConfirm={async (override) => setStartedId(await props.onStart({
                  ...current.input,
                  membershipId: current.result.selectedMembershipId ?? undefined,
                  ...(override ? { override } : {})
                }))}
              />
            )}
          </div>
        )}
        {step === "done" && (
          <div className="mt-2 space-y-2" role="status">
            {login ? (
              <>
                <p className="text-failed">
                  The CLI is not logged in. Run <code className="select-all text-failed">{login}</code> in a terminal, then try again.
                </p>
                <Button size="sm" variant="outline" type="button" onClick={() => { setStartedId(null); setPreview(null); props.onClearError(); }}>Try again</Button>
              </>
            ) : task?.status === "failed" ? (
              <p className="text-failed">The task failed. Finish to read its live log.</p>
            ) : (
              <p className="text-foreground">The task has started{task ? ` (${task.status.replaceAll("_", " ")})` : ""}. You can follow it in the cockpit.</p>
            )}
            <Button size="sm" type="button" onClick={props.onClose}>
              Finish
            </Button>
          </div>
        )}
      </section>
    </dialog>
  );
}
