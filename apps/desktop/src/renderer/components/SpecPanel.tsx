import { useState, type ReactNode } from "react";
import { FileText } from "lucide-react";
import { SpecPayloadSchema } from "@acp/shared";
import type { Artifact, SpecPayload } from "@acp/shared";
import { afterKeys, resolvedInputs, unresolvedRedFlags } from "../lib/spec";
import { Button } from "@/components/ui/button";
import { field } from "@/lib/field";

interface SpecPanelProps {
  specs: Artifact[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  request: string;
  onRequestChange: (request: string) => void;
  modelPicker: ReactNode;
  pinnedModel: boolean;
  notice?: ReactNode;
  canCreate: boolean;
  onCreate: (request: string) => Promise<Artifact | null>;
  onApprove: (specId: string, resolutions: Record<string, string>) => Promise<void>;
  /** Typed resolutions by spec id. Held by the caller, so neither another spec nor another workspace loses them. */
  inputsBySpec: Record<string, Record<string, string>>;
  onInput: (specId: string, assumptionId: string, text: string) => void;
}

const statusText: Record<SpecPayload["status"], string> = {
  running: "Drafting and reviewing the spec...",
  awaiting_model: "Waiting for a model",
  awaiting_approval: "Awaiting approval",
  approved: "Approved",
  failed: "Failed"
};

function List({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <h3 className="mb-1 font-medium text-foreground">{title}</h3>
      {items.length === 0 ? <p className="text-subtle-foreground">None.</p> : (
        <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
          {items.map((item, index) => <li key={index} className="break-words">{item}</li>)}
        </ul>
      )}
    </div>
  );
}

function Text({ title, text }: { title: string; text: string }) {
  return (
    <details>
      <summary className="cursor-pointer font-medium text-foreground">{title}</summary>
      <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">{text}</p>
    </details>
  );
}

interface SpecReviewViewProps {
  payload: SpecPayload;
  inputs: Record<string, string>;
  onInput: (assumptionId: string, text: string) => void;
  onApprove: (resolutions: Record<string, string>) => Promise<void>;
}

function SpecReviewView({ payload, inputs, onInput, onApprove }: SpecReviewViewProps) {
  const [approving, setApproving] = useState(false);
  const { draft, review, plan, status } = payload;
  const open = unresolvedRedFlags(review?.assumptions ?? [], inputs);
  const editable = status === "awaiting_approval";

  return (
    <div className="space-y-3">
      <p role="status" className="inline-flex rounded-full border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 font-medium tabular-nums text-foreground">
        {statusText[status]}
      </p>
      {payload.error && <p className="whitespace-pre-wrap break-words text-failed">{payload.error}</p>}
      {payload.sameMembershipFallback && <p className="text-attention">One account wrote and reviewed this spec, because no other was free.</p>}
      {review && <Text title="Final spec" text={review.finalSpec} />}
      {draft && <Text title="Design" text={draft.design} />}
      {draft && <List title="Acceptance criteria" items={draft.acceptanceCriteria} />}
      {review && (
        <>
          <List title="Edge cases" items={review.edgeCases} />
          <List title="Cost and risk" items={review.costRisks} />
          <div className="overflow-x-auto rounded-xl border border-white/[0.08] bg-white/[0.02]">
            <table className="w-full border-collapse text-left">
              <caption className="p-2.5 text-left font-medium text-foreground">Assumptions</caption>
              <thead className="text-subtle-foreground">
                <tr><th className="p-1">Kind</th><th className="p-1">Statement</th><th className="p-1">Resolution</th></tr>
              </thead>
              <tbody>
                {review.assumptions.map((a) => (
                  <tr key={a.id} className={`border-t border-border align-top ${a.redFlag ? "bg-failed/10" : ""}`}>
                    <td className="p-1">
                      {a.kind}<br /><span className="text-muted-foreground">{a.severity}{a.redFlag ? " · red flag" : ""}</span>
                    </td>
                    <td className="break-words p-1">
                      {a.statement}
                      {a.rationale && <p className="text-muted-foreground">{a.rationale}</p>}
                    </td>
                    <td className="p-1">
                      <input aria-label={`Resolution for ${a.statement}`} aria-required={a.redFlag} maxLength={2000}
                        disabled={!editable} value={(editable ? inputs[a.id] : payload.resolutions[a.id]) ?? ""}
                        onChange={(e) => onInput(a.id, e.target.value)}
                        className={field} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {plan && (
        <div>
          <h3 className="mb-1 font-medium text-foreground">Tasks</h3>
          <ul className="space-y-1">
            {plan.nodes.map((node) => (
              <li key={node.key} className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-2.5 surface-highlight">
                <span className="font-mono text-foreground">{node.key}</span> {node.title} <span className="text-muted-foreground">({node.profile})</span>
                {node.dependsOn.length > 0 && <p className="text-muted-foreground">{afterKeys(node)}</p>}
                <p className="break-words text-muted-foreground">Files: {node.files.join(", ") || "none listed"}</p>
                <Text title="Prompt" text={node.prompt} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {editable && (
        <Button size="sm" type="button" className="active:scale-[0.98]" disabled={open > 0 || approving}
          onClick={() => { setApproving(true); void onApprove(resolvedInputs(inputs)).finally(() => setApproving(false)); }}>
          Approve and start
        </Button>
      )}
      {editable && open > 0 && <span className="ml-2 text-failed">{open} red flag{open > 1 ? "s" : ""} unresolved</span>}
    </div>
  );
}

export function SpecPanel({ specs, selectedId, onSelect, request, onRequestChange, modelPicker, pinnedModel, notice, canCreate, onCreate, onApprove, inputsBySpec, onInput }: SpecPanelProps) {
  const [creating, setCreating] = useState(false);
  const spec = specs.find((entry) => entry.id === selectedId);
  const parsed = spec ? SpecPayloadSchema.safeParse(spec.payload) : null;

  async function submit() {
    if (!canCreate || creating || !request.trim()) return;
    setCreating(true);
    try {
      const created = await onCreate(request.trim());
      if (!created) return;
      onRequestChange("");
    } finally {
      setCreating(false);
    }
  }

  return (
    <section aria-label="Spec" className="flex min-h-0 flex-1 flex-col gap-3 text-xs">
      <form className="flex flex-col gap-2 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3 surface-highlight"
        onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <textarea aria-label="Spec request" placeholder="Describe what to specify and build..." maxLength={8000}
          value={request} disabled={creating} onChange={(e) => onRequestChange(e.target.value)}
          className={`min-h-20 resize-y ${field}`} />
        <div className="flex flex-wrap items-center gap-2">
          {modelPicker}
          <Button size="sm" variant="secondary" type="submit" className="active:scale-[0.98]"
            disabled={!canCreate || creating || !request.trim()}>
            {creating ? "Creating..." : "Create spec"}
          </Button>
        </div>
        {pinnedModel && <p className="text-muted-foreground">The same model is selected for drafting, review, and running the tasks.</p>}
      </form>
      {spec && (
        <select aria-label="Spec" value={spec.id} onChange={(e) => onSelect(e.target.value)}
          className={field}>
          {specs.map((entry) => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
        </select>
      )}
      {spec && notice}
      <div className="min-h-0 flex-1 overflow-auto">
        {!spec ? (
          <div className="canvas-dot-grid flex flex-col items-center justify-center gap-2 rounded-xl border border-white/[0.08] px-6 py-10 text-center">
            <FileText aria-hidden="true" className="size-5 text-muted-foreground" />
            <p className="text-sm font-medium text-foreground">No specs yet.</p>
            <p className="max-w-sm text-xs leading-5 text-muted-foreground">Describe a feature above to draft a plan, review assumptions, and split the work into tasks.</p>
          </div>
        )
          : parsed?.success ? (
            <SpecReviewView key={spec.id} payload={parsed.data} inputs={inputsBySpec[spec.id] ?? {}}
              onInput={(id, text) => onInput(spec.id, id, text)}
              onApprove={(resolutions) => onApprove(spec.id, resolutions)} />
          )
            : <p className="text-muted-foreground">Spec payload is invalid.</p>}
      </div>
    </section>
  );
}
