import { selectionSchema, type EffortLevel, type ModelCatalog, type ModelSelection } from "@acp/shared";

export interface ModelTargetDraft {
  accountId: string;
  model: string;
  reasoningEffort: EffortLevel | "";
}

export interface PinnedModelDraft {
  mode: "pinned";
  primary: ModelTargetDraft;
  fallback: ModelTargetDraft | null;
}

export type ModelDraft = Extract<ModelSelection, { mode: "auto" }> | PinnedModelDraft;

export const emptyModelTarget: ModelTargetDraft = { accountId: "", model: "", reasoningEffort: "" };

export const effortLabels: Record<EffortLevel, string> = {
  low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max"
};

export function chooseModelTarget(catalog: ModelCatalog, target: ModelTargetDraft, update: Partial<ModelTargetDraft>): ModelTargetDraft {
  const next = { ...target, ...update };
  const account = catalog.find(({ accountId }) => accountId === next.accountId);
  const model = account?.models.find(({ model }) => model === next.model);
  return {
    accountId: next.accountId,
    model: model?.model ?? "",
    reasoningEffort: next.reasoningEffort && model?.efforts.includes(next.reasoningEffort) ? next.reasoningEffort : ""
  };
}

export function choosePrimaryTarget(catalog: ModelCatalog, draft: PinnedModelDraft, update: Partial<ModelTargetDraft>): PinnedModelDraft {
  const primary = chooseModelTarget(catalog, draft.primary, update);
  const account = catalog.find(({ accountId }) => accountId === primary.accountId);
  const needsNewBackup = draft.fallback?.accountId && primary.accountId !== draft.primary.accountId
    && !account?.backupAccountIds.includes(draft.fallback.accountId);
  return { ...draft, primary, fallback: needsNewBackup ? emptyModelTarget : draft.fallback };
}

export function completeModelDraft(catalog: ModelCatalog, draft: ModelDraft): ModelSelection | null {
  const parsed = selectionSchema(catalog).safeParse(draft);
  return parsed.success ? parsed.data : null;
}

export function chooseChatModel(
  catalog: ModelCatalog, current: ModelSelection, target: Pick<ModelTargetDraft, "accountId" | "model">,
  effort?: EffortLevel
): ModelSelection | null {
  const account = catalog.find(a => a.accountId === target.accountId);
  const efforts = account?.models.find(m => m.model === target.model)?.efforts;
  if (!efforts?.length) return null;
  const previous = current.mode === "pinned" ? current.primary.reasoningEffort : undefined;
  const reasoningEffort = effort ?? (previous && efforts.includes(previous) ? previous
    : efforts.includes("medium") ? "medium" : efforts[0]!);
  const primary = { accountId: target.accountId, model: target.model, reasoningEffort };
  const fallback = current.mode === "pinned" ? current.fallback : null;
  return completeModelDraft(catalog, { mode: "pinned", primary, fallback })
    ?? completeModelDraft(catalog, { mode: "pinned", primary, fallback: null });
}

export function describeModelChoice(catalog: ModelCatalog, selection: ModelSelection, labels: Readonly<Record<string, string>>) {
  if (selection.mode === "auto") return { text: "Auto", unavailable: false };
  const targetText = (target: typeof selection.primary) =>
    `${labels[target.accountId] ?? target.accountId} · ${modelName(target.model)} · ${effortLabels[target.reasoningEffort]}`;
  const backup = selection.fallback ? ` · Backup ${targetText(selection.fallback)}` : "";
  return { text: `${targetText(selection.primary)}${backup}`, unavailable: completeModelDraft(catalog, selection) === null };
}

/** What people read. The id stays what is stored and sent to the CLI. */
export function modelName(id: string): string {
  const [, provider, rest] = /^(gpt|claude|gemini)-(.+)$/.exec(id) ?? [];
  if (!rest) return id;
  const name = rest.replace(/-\d{8}$/, "").replace(/(\d)-(\d)(?=-|$)/, "$1.$2")
    .split("-").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
  return provider === "gpt" ? name : `${provider === "claude" ? "Claude" : "Gemini"} ${name}`;
}

export const MODEL_FAMILIES = ["GPT", "Claude", "Gemini", "Other"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

export function modelFamily(model: string): ModelFamily {
  return model.startsWith("gpt-") ? "GPT" : model.startsWith("claude-") ? "Claude" : model.startsWith("gemini-") ? "Gemini" : "Other";
}

export function chatEfforts(supported: readonly EffortLevel[] = []): EffortLevel[] {
  return ["low", "medium", "high", ...supported.filter((effort) => effort === "xhigh" || effort === "max")];
}
