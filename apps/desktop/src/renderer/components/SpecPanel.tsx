import { useState } from "react";
import { SpecPayloadSchema } from "@acp/shared";
import type { Artifact, SpecPayload } from "@acp/shared";
import { afterKeys, pinnedSpecId, resolvedInputs, unresolvedRedFlags } from "../lib/spec";

interface SpecPanelProps {
  specs: Artifact[];
  canCreate: boolean;
  onCreate: (request: string) => Promise<Artifact | null>;
  onApprove: (specId: string, resolutions: Record<string, string>) => Promise<void>;
  /** Typed resolutions by spec id. Held by the caller, so neither another spec nor another workspace loses them. */
  inputsBySpec: Record<string, Record<string, string>>;
  onInput: (specId: string, assumptionId: string, text: string) => void;
}

const statusText: Record<SpecPayload["status"], string> = {
  running: "Architect and skeptic passes running...",
  awaiting_approval: "Awaiting approval",
  approved: "Approved",
  failed: "Failed"
};

function List({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <h3 className="mb-1 font-medium text-zinc-300">{title}</h3>
      {items.length === 0 ? <p className="text-zinc-500">None.</p> : (
        <ul className="list-disc space-y-1 pl-4 text-zinc-400">
          {items.map((item, index) => <li key={index} className="break-words">{item}</li>)}
        </ul>
      )}
    </div>
  );
}

function Text({ title, text }: { title: string; text: string }) {
  return (
    <details>
      <summary className="cursor-pointer font-medium text-zinc-300">{title}</summary>
      <p className="mt-1 whitespace-pre-wrap break-words text-zinc-400">{text}</p>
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
      <p role="status" className="text-zinc-300">{statusText[status]}</p>
      {payload.error && <p className="whitespace-pre-wrap break-words text-rose-300">{payload.error}</p>}
      {payload.sameMembershipFallback && <p className="text-amber-200">Same membership fallback: one account wrote and reviewed this spec.</p>}
      {review && <Text title="Final spec" text={review.finalSpec} />}
      {draft && <Text title="Design" text={draft.design} />}
      {draft && <List title="Acceptance criteria" items={draft.acceptanceCriteria} />}
      {review && (
        <>
          <List title="Edge cases" items={review.edgeCases} />
          <List title="Cost and risk" items={review.costRisks} />
          <table className="w-full border-collapse text-left">
            <caption className="mb-1 text-left font-medium text-zinc-300">Assumptions</caption>
            <thead className="text-zinc-500">
              <tr><th className="p-1">Kind</th><th className="p-1">Statement</th><th className="p-1">Resolution</th></tr>
            </thead>
            <tbody>
              {review.assumptions.map((a) => (
                <tr key={a.id} className={`border-t border-zinc-800 align-top ${a.redFlag ? "bg-rose-950" : ""}`}>
                  <td className="p-1">
                    {a.kind}<br /><span className="text-zinc-400">{a.severity}{a.redFlag ? " · red flag" : ""}</span>
                  </td>
                  <td className="break-words p-1">
                    {a.statement}
                    {a.rationale && <p className="text-zinc-400">{a.rationale}</p>}
                  </td>
                  <td className="p-1">
                    <input aria-label={`Resolution for ${a.statement}`} aria-required={a.redFlag} maxLength={2000}
                      disabled={!editable} value={(editable ? inputs[a.id] : payload.resolutions[a.id]) ?? ""}
                      onChange={(e) => onInput(a.id, e.target.value)}
                      className="w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {plan && (
        <div>
          <h3 className="mb-1 font-medium text-zinc-300">Tasks</h3>
          <ul className="space-y-1">
            {plan.nodes.map((node) => (
              <li key={node.key} className="rounded border border-zinc-800 p-2">
                <span className="font-mono text-cyan-300">{node.key}</span> {node.title} <span className="text-zinc-400">({node.profile})</span>
                {node.dependsOn.length > 0 && <p className="text-zinc-400">{afterKeys(node)}</p>}
                <p className="break-words text-zinc-400">Files: {node.files.join(", ") || "none listed"}</p>
                <Text title="Prompt" text={node.prompt} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {editable && (
        <button type="button" disabled={open > 0 || approving}
          onClick={() => { setApproving(true); void onApprove(resolvedInputs(inputs)).finally(() => setApproving(false)); }}
          className="rounded bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500 disabled:opacity-40">
          Approve and start
        </button>
      )}
      {editable && open > 0 && <span className="ml-2 text-rose-300">{open} red flag{open > 1 ? "s" : ""} unresolved</span>}
    </div>
  );
}

export function SpecPanel({ specs, canCreate, onCreate, onApprove, inputsBySpec, onInput }: SpecPanelProps) {
  const [request, setRequest] = useState("");
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const shownId = pinnedSpecId(selectedId, specs);
  if (shownId !== selectedId) setSelectedId(shownId);
  const spec = specs.find((entry) => entry.id === shownId);
  const parsed = spec ? SpecPayloadSchema.safeParse(spec.payload) : null;

  async function submit() {
    setCreating(true);
    const created = await onCreate(request.trim());
    setCreating(false);
    if (!created) return;
    setRequest("");
    setSelectedId(created.id);
  }

  return (
    <section aria-label="Spec" className="flex min-h-0 flex-1 flex-col gap-3 text-xs">
      <form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <textarea aria-label="Spec request" placeholder="Describe what to specify and build..." maxLength={8000}
          value={request} onChange={(e) => setRequest(e.target.value)}
          className="min-h-20 resize-y rounded border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm" />
        <button type="submit" disabled={!canCreate || creating || !request.trim()}
          className="self-start rounded border border-cyan-700 bg-cyan-950 px-3 py-1.5 text-cyan-100 disabled:opacity-40">
          {creating ? "Creating..." : "Create spec"}
        </button>
      </form>
      {spec && (
        <select aria-label="Spec" value={spec.id} onChange={(e) => setSelectedId(e.target.value)}
          className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1">
          {specs.map((entry) => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
        </select>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        {!spec ? <p className="text-zinc-500">No specs yet.</p>
          : parsed?.success ? (
            <SpecReviewView key={spec.id} payload={parsed.data} inputs={inputsBySpec[spec.id] ?? {}}
              onInput={(id, text) => onInput(spec.id, id, text)}
              onApprove={(resolutions) => onApprove(spec.id, resolutions)} />
          )
            : <p className="text-zinc-400">Spec payload is invalid.</p>}
      </div>
    </section>
  );
}
