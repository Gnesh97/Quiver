import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import type { SetupInput, SetupProposal } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { buildSetupFromDraft, draftFromSetup, stackLabel, type SetupDraft } from "@/lib/setup-helpers";
import { cn } from "@/lib/utils";

const fields = [
  ["link", "Link folders"],
  ["prepare", "Prepare commands"],
  ["build", "Build checks"],
  ["lint", "Lint checks"],
  ["test", "Test checks"],
  ["denyPaths", "Blocked paths"]
] as const;

export function ProjectSetupCard({ proposal, projectName, saving, error, mode, onSave, onDismiss, onClearError, draft: controlledDraft, onDraftChange }: {
  proposal: SetupProposal;
  projectName: string;
  saving: boolean;
  error: string | null;
  mode: "banner" | "settings";
  onSave: (input: SetupInput) => Promise<boolean>;
  onDismiss?: () => void;
  onClearError?: () => void;
  draft?: SetupDraft;
  onDraftChange?: (next: SetupDraft) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const initial = useMemo(() => draftFromSetup(proposal.setup), [proposal.setup]);
  const [localDraft, setLocalDraft] = useState(initial);
  const [validation, setValidation] = useState<string | null>(null);
  const lastScopeRef = useRef({ projectName, exists: proposal.exists });
  const id = useId();
  const activeDraft = controlledDraft ?? localDraft;
  const dirty = activeDraft.approve !== initial.approve || fields.some(([key]) => activeDraft[key] !== initial[key]);

  useEffect(() => {
    const scopeChanged = lastScopeRef.current.projectName !== projectName || lastScopeRef.current.exists !== proposal.exists;
    lastScopeRef.current = { projectName, exists: proposal.exists };
    if (!scopeChanged && dirty) return;
    if (controlledDraft === undefined) setLocalDraft(initial);
    setValidation(null);
    if (scopeChanged) setExpanded(false);
  }, [initial, projectName, proposal.exists, dirty, controlledDraft]);

  if (proposal.exists) {
    return mode === "banner" ? null : (
      <p className="text-xs text-muted-foreground">Project setup is already saved in .acp.yaml.</p>
    );
  }

  const detected = proposal.stacks.length
    ? `Detected: ${proposal.stacks.map(stackLabel).join(", ")}.`
    : "No tools detected yet.";
  const failure = validation ?? error;
  const showSummary = mode === "banner" && !expanded;

  function update(changes: Partial<SetupDraft>) {
    const next = { ...activeDraft, ...changes };
    if (onDraftChange) onDraftChange(next);
    else setLocalDraft(next);
    setValidation(null);
    onClearError?.();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const result = buildSetupFromDraft(proposal.setup, activeDraft);
    if (!result.ok) {
      setValidation(result.error);
      return;
    }
    setValidation(null);
    void onSave(result.input);
  }

  return (
    <section role="region" aria-label="Project setup"
      data-unsaved={dirty ? "" : undefined}
      className="@container min-w-0 rounded-lg border bg-background px-3 py-2 text-xs [overflow-wrap:anywhere]">
      <div className="grid">
        {mode === "banner" && (
          <div data-open={showSummary} inert={!showSummary}
            className="q-disclosure-content col-start-1 row-start-1 flex flex-wrap items-center gap-2 self-start">
            <p className="flex-1 basis-48">
              Set up {projectName} for tasks? <span className="text-muted-foreground">{detected}</span>
            </p>
            <Button type="button" size="xs" onClick={() => setExpanded(true)}>Review setup</Button>
            {onDismiss && <Button type="button" size="xs" variant="ghost" onClick={onDismiss}>Not now</Button>}
          </div>
        )}
        <form data-open={!showSummary} inert={showSummary}
          className={cn("col-start-1 row-start-1 space-y-3", mode === "banner" && "q-disclosure-content")} onSubmit={submit}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-medium">Review project setup</h3>
              <p className="text-muted-foreground">{detected}</p>
            </div>
            {mode === "banner" && (
              <Button type="button" size="xs" variant="ghost" onClick={() => setExpanded(false)}>Collapse</Button>
            )}
          </div>
          <div className="grid gap-2 @lg:grid-cols-2">
            {fields.map(([key, label]) => (
              <div key={key} className="min-w-0 space-y-1">
                <label htmlFor={`${id}-${key}`}>{label}</label>
                <textarea
                  id={`${id}-${key}`}
                  rows={2}
                  className="block w-full resize-y rounded-md border bg-background px-2 py-1 text-xs focus-visible:outline-2 focus-visible:outline-ring"
                  value={activeDraft[key]}
                  disabled={saving}
                  onChange={(event) => update({ [key]: event.target.value })}
                  aria-describedby={key === "denyPaths" ? `${id}-patterns` : undefined}
                />
                {key === "denyPaths" && (
                  <p id={`${id}-patterns`} className="text-muted-foreground">One pattern per line, such as *.p12 or .env.*</p>
                )}
              </div>
            ))}
          </div>
          <div>
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={activeDraft.approve} disabled={saving}
                aria-describedby={`${id}-approval`}
                onChange={(event) => update({ approve: event.target.checked })} />
              Allow these commands to run automatically
            </label>
            <p id={`${id}-approval`} className="pl-5 text-muted-foreground">These commands run code from this repository.</p>
          </div>
          {failure && <div role="alert" className="text-destructive">{failure}</div>}
          <Button type="submit" size="sm" disabled={saving}>{saving ? "Saving..." : "Save project setup"}</Button>
        </form>
      </div>
    </section>
  );
}
