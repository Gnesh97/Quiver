import type { CreateTaskInput, DryRunPreview, EffortLevel, ModelTier, ProviderState, RoutingOverride, TaskProfileId } from "@acp/shared";

/** What the person picked for the next task. A missing value means Auto. */
export interface Pill {
  membershipId?: string;
  tier?: ModelTier;
  effort?: EffortLevel;
}

export function taskInput(prompt: string, profile: TaskProfileId, pill: Pill): Omit<CreateTaskInput, "workspaceId"> {
  const override: RoutingOverride = { ...(pill.tier && { tier: pill.tier }), ...(pill.effort && { effort: pill.effort }) };
  return {
    prompt: prompt.trim(),
    profile,
    ...(pill.membershipId && { membershipId: pill.membershipId }),
    ...((pill.tier || pill.effort) && { override })
  };
}

/** Running a plan keeps the account the person saw in it. */
export function plannedInput(input: CreateTaskInput, preview: DryRunPreview): CreateTaskInput {
  // A task that will wait takes whichever account frees up first, unless one was picked.
  return { ...input, membershipId: preview.waits ? input.membershipId : preview.selectedMembershipId ?? undefined };
}

export function accountName(id: string, providers: Pick<ProviderState, "membershipId" | "label">[]): string {
  return providers.find((provider) => provider.membershipId === id)?.label ?? id;
}

/** Why Run would refuse: a picked account is never swapped for another one without a plan. */
export function accountProblem(picked: string | undefined, selected: string | null, providers: Pick<ProviderState, "membershipId" | "label">[]): string | null {
  if (picked && picked !== selected) return `${accountName(picked, providers)} cannot take a task right now, so Run will not start. Pick another account or Auto.`;
  return selected ? null : "No AI account is ready, so Run will not start.";
}

export function pillLabel(pill: Pill, providers: Pick<ProviderState, "membershipId" | "label">[]): string {
  return [pill.membershipId && accountName(pill.membershipId, providers), pill.tier, pill.effort && `${pill.effort} effort`].filter(Boolean).join(", ") || "Auto";
}
