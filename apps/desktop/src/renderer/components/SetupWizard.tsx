import { useEffect, useRef, useState } from "react";
import type { CreateTaskInput, DryRunPreview, ProviderState, Task, TaskRun, Workspace } from "@acp/shared";
import { CLI_HELP, isCliFound, setupState } from "../lib/setup";
import { DryRunCard } from "./DryRunCard";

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

const button = "rounded border border-zinc-700 px-3 py-1.5 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40";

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
      className="m-auto max-h-[90vh] w-11/12 max-w-2xl overflow-auto rounded-lg border border-zinc-700 bg-zinc-950 p-5 text-sm text-zinc-200 shadow-2xl backdrop:bg-black/70"
      onCancel={(event) => { event.preventDefault(); props.onClose(); }}
    >
      <div className="flex items-center justify-between gap-3">
        <h2 id="setup-title" className="text-base font-semibold text-zinc-100">Set up ACP cockpit</h2>
        <button className="text-zinc-400 hover:text-zinc-100" onClick={props.onClose}>Close</button>
      </div>

      {props.error && (
        <p role="alert" className="mt-3 break-all rounded border border-rose-700 bg-rose-950 px-3 py-2 text-rose-200">{props.error}</p>
      )}

      <section className="mt-4" aria-labelledby="setup-clis">
        <div className="flex items-center justify-between gap-2">
          <h3 id="setup-clis" tabIndex={-1} className="font-medium text-zinc-100">1. Coding CLIs</h3>
          <button className={button} disabled={busy !== null} onClick={() => during("health", props.onCheckHealth)}>
            {busy === "health" ? "Checking..." : "Check again"}
          </button>
        </div>
        <ul className="mt-2 space-y-1.5">
          {props.providers.filter((provider) => provider.enabled).map((provider) => (
            <li key={provider.membershipId} className="rounded border border-zinc-800 px-3 py-2">
              <div className="flex justify-between gap-2">
                <span>{provider.label}</span>
                {isCliFound(provider) ? <span className="text-emerald-300">Found</span>
                  : provider.healthStatus === "unknown" ? <span className="text-zinc-400">Checking...</span>
                  : <span className="text-amber-300">Not found</span>}
              </div>
              {provider.healthStatus === "unavailable" && (
                // The daemon keeps the PATH it was started with.
                <p className="mt-1 text-xs text-zinc-400">Just installed it? Open Settings, choose Stop background service and quit, then open the app again.</p>
              )}
              {provider.healthStatus === "unavailable" && CLI_HELP[provider.adapter] && (
                <p className="mt-1 text-xs text-zinc-400">
                  Install: <code className="select-all break-all text-zinc-300">{CLI_HELP[provider.adapter]!.install}</code>
                </p>
              )}
            </li>
          ))}
        </ul>
        {step === "detect" && <p role="status" className="mt-2 text-amber-300">{blocker}</p>}
      </section>

      <section className="mt-4 border-t border-zinc-800 pt-4" aria-labelledby="setup-workspace">
        <h3 id="setup-workspace" tabIndex={-1} className="font-medium text-zinc-100">2. Repository</h3>
        <p className="mt-2 break-all text-zinc-400">
          {workspace ? `${workspace.name} (${workspace.rootPath})` : "Choose a local git repository. Tasks run in separate worktrees of it."}
        </p>
        {step !== "done" && (
          <button className={`mt-2 ${button}`} disabled={step === "detect" || busy !== null || props.starting}
            onClick={() => during("workspace", props.onAddWorkspace)}>
            {busy === "workspace" ? "Adding..." : workspace ? "Choose another folder..." : "Choose folder..."}
          </button>
        )}
      </section>

      <section className="mt-4 border-t border-zinc-800 pt-4" aria-labelledby="setup-task">
        <h3 id="setup-task" tabIndex={-1} className="font-medium text-zinc-100">3. First task (read-only)</h3>
        {(step === "detect" || step === "workspace") && <p className="mt-2 text-zinc-400">Available after steps 1 and 2.</p>}
        {step === "task" && (
          <div className="mt-2 space-y-2">
            <textarea
              aria-label="First task prompt"
              className="min-h-20 w-full resize-y rounded border border-zinc-700 bg-zinc-900 px-3 py-2"
              value={prompt}
              disabled={busy !== null || props.starting}
              onChange={(event) => { setPrompt(event.target.value); props.onClearError(); }}
            />
            {blocker && <p role="status" className="text-amber-300">{blocker}</p>}
            {(!current || blocker) && (
              <button className={button} disabled={!input.workspaceId || !input.prompt || busy !== null} onClick={runPreview}>
                {busy === "preview" ? "Previewing..." : blocker ? "Check again" : "Preview"}
              </button>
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
                <p className="text-rose-300">
                  The CLI is not logged in. Run <code className="select-all text-rose-100">{login}</code> in a terminal, then try again.
                </p>
                <button className={button} onClick={() => { setStartedId(null); setPreview(null); props.onClearError(); }}>Try again</button>
              </>
            ) : task?.status === "failed" ? (
              <p className="text-rose-300">The task failed. Finish to read its live log.</p>
            ) : (
              <p className="text-zinc-300">The task has started{task ? ` (${task.status.replaceAll("_", " ")})` : ""}. You can follow it in the cockpit.</p>
            )}
            <button className="rounded bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500" onClick={props.onClose}>
              Finish
            </button>
          </div>
        )}
      </section>
    </dialog>
  );
}
