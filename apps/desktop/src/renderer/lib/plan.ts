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
  return { ...input, membershipId: preview.selectedMembershipId ?? undefined };
}

export function accountName(id: string, providers: Pick<ProviderState, "membershipId" | "label">[]): string {
  return providers.find((provider) => provider.membershipId === id)?.label ?? id;
}

export function pillLabel(pill: Pill, providers: Pick<ProviderState, "membershipId" | "label">[]): string {
  return [pill.membershipId && accountName(pill.membershipId, providers), pill.tier, pill.effort && `${pill.effort} effort`].filter(Boolean).join(", ") || "Auto";
}
