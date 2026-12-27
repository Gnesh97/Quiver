import type { CreateTaskInput, DryRunPreview, ModelSelection, ProviderState, TaskProfileId } from "@acp/shared";

export function taskInput(prompt: string, profile: TaskProfileId, selection?: ModelSelection): Omit<CreateTaskInput, "workspaceId"> {
  return { prompt: prompt.trim(), profile, ...(selection && { selection }) };
}

export function plannedInput(input: CreateTaskInput, preview: DryRunPreview): CreateTaskInput {
  // Never mix a model choice (including an inherited one) with legacy account routing.
  if (input.selection || input.chatSessionId || preview.waits) return input;
  return { ...input, membershipId: preview.selectedMembershipId ?? undefined };
}

export function accountName(id: string, providers: Pick<ProviderState, "membershipId" | "label">[]): string {
  return providers.find((provider) => provider.membershipId === id)?.label ?? id;
}
