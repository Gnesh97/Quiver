import {
  initialSelectionState, manualModels, type ModelCatalog, type ModelEfforts, type ModelSelection,
  type ModelTarget, type ProviderMembershipConfig, type SelectionState
} from "@acp/shared";

/** The daemon supplies a canonical key for shared CLI homes. Never send paths to the renderer. */
type Account = Pick<ProviderMembershipConfig, "id" | "enabled" | "adapter"> & { quotaKey?: string };

export function buildModelCatalog(accounts: readonly Account[], restrictions: ModelEfforts = {}): ModelCatalog {
  const eligible = accounts.filter((a) => a.enabled && manualModels(a.adapter).length > 0);
  return eligible.map(({ id, adapter, quotaKey }) => ({
    accountId: id,
    adapter,
    models: manualModels(adapter).map(({ model, efforts }) => {
      const allowed = restrictions[adapter]?.[model];
      return { model, efforts: allowed ? efforts.filter((e) => allowed.includes(e)) : efforts };
    }),
    backupAccountIds: eligible.filter((other) => other.id !== id &&
      (other.adapter !== adapter || !quotaKey || other.quotaKey !== quotaKey)).map((other) => other.id)
  }));
}

export function resolveSelection(explicit?: ModelSelection, inherited?: ModelSelection): ModelSelection {
  return explicit ?? inherited ?? { mode: "auto" };
}

export function changeSelection(state: SelectionState, selection: ModelSelection, running: boolean): SelectionState {
  const changed = running ? { ...state, nextSelection: selection } : initialSelectionState(selection);
  return { ...changed, revision: state.revision + 1 };
}

export type Availability = "ready" | "busy" | "limited" | "unavailable" | "invalid";
export type TargetDecision = "auto" | "primary" | "fallback" | "wait" | "pause" | "invalid";

/** Decide at a turn boundary. A hard limit wins even before the account snapshot catches up. */
export function decideTarget(
  state: SelectionState,
  availability: (target: ModelTarget) => Availability,
  exhaustedAccountId?: string
): TargetDecision {
  const choice = state.nextSelection ?? state.selection;
  if (choice.mode === "auto") return "auto";
  const slot = state.nextSelection ? "primary" : state.activeSlot ?? "primary";
  const target = choice[slot];
  if (!target) return "invalid";
  const check = (t: ModelTarget) => t.accountId === exhaustedAccountId ? "limited" : availability(t);
  switch (check(target)) {
    case "ready": return slot;
    case "busy": return "wait";
    case "limited":
      return slot === "primary" && choice.fallback && check(choice.fallback) === "ready" ? "fallback" : "pause";
    case "unavailable":
    case "invalid": return "invalid";
  }
}
