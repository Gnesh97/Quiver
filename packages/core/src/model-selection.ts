import {
  initialSelectionState, manualModels, type ModelCatalog, type ModelEfforts, type ModelSelection,
  type ModelTarget, type ProviderMembershipConfig, type SelectionState
} from "@acp/shared";

/** The daemon supplies a canonical key for shared CLI homes. Never send paths to the renderer. */
type Account = Pick<ProviderMembershipConfig, "id" | "enabled" | "adapter"> & { quotaKey?: string };

// Without two resolved Codex homes we cannot establish that a backup has separate quota.
function sameQuota(a: Account, b: Account): boolean {
  if (a.id === b.id) return true;
  if (a.adapter !== b.adapter) return false;
  if (!a.quotaKey || !b.quotaKey) return a.adapter === "codex-cli";
  return a.quotaKey === b.quotaKey;
}

export function exhaustedAccounts(accounts: readonly Account[], id: string): ReadonlySet<string> {
  const source = accounts.find((a) => a.id === id);
  return new Set(source ? accounts.filter((a) => sameQuota(source, a)).map((a) => a.id) : [id]);
}

export function buildModelCatalog(accounts: readonly Account[], restrictions: ModelEfforts = {}): ModelCatalog {
  const eligible = accounts.filter((a) => a.enabled && manualModels(a.adapter).length > 0);
  return eligible.map((account) => ({
    accountId: account.id,
    adapter: account.adapter,
    models: manualModels(account.adapter).map(({ model, efforts }) => {
      const allowed = restrictions[account.adapter]?.[model];
      return { model, efforts: allowed ? efforts.filter((e) => allowed.includes(e)) : efforts };
    }),
    backupAccountIds: eligible.filter((other) => !sameQuota(account, other)).map((other) => other.id)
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
  exhausted?: ReadonlySet<string>
): TargetDecision {
  const choice = state.nextSelection ?? state.selection;
  if (choice.mode === "auto") return "auto";
  const slot = state.nextSelection ? "primary" : state.activeSlot ?? "primary";
  const target = choice[slot];
  if (!target) return "invalid";
  const check = (t: ModelTarget) => exhausted?.has(t.accountId) ? "limited" : availability(t);
  switch (check(target)) {
    case "ready": return slot;
    case "busy": return "wait";
    case "limited":
      return slot === "primary" && choice.fallback && check(choice.fallback) === "ready" ? "fallback" : "pause";
    case "unavailable":
    case "invalid": return "invalid";
  }
}
