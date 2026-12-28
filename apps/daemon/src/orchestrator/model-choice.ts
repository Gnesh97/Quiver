import { decideTarget, resolveSelection, sameModelQuota } from "@acp/core";
import type { ModelSelection, ModelTarget, ProviderMembershipConfig, SelectionState } from "@acp/shared";
import type { DaemonRepository } from "../db/repository.js";
import type { ProviderPool } from "./provider-pool.js";

export function workerChoice(
  repo: DaemonRepository,
  workspaceId: string,
  chatSessionId?: string | null,
  explicit?: ModelSelection
): ModelSelection {
  if (chatSessionId == null) return resolveSelection(explicit);
  const chat = repo.getChatSession(chatSessionId);
  if (!chat || chat.workspaceId !== workspaceId) {
    throw Object.assign(new Error("Chat not found in this project."), { code: "NOT_FOUND" });
  }
  return resolveSelection(explicit, chat.workerSelection);
}

type ModelPick =
  | { kind: "auto" }
  | { kind: "pause" }
  | { kind: "wait"; target: ModelTarget; membership: ProviderMembershipConfig }
  | { kind: "ready"; slot: "primary" | "fallback"; target: ModelTarget; membership: ProviderMembershipConfig };

const unavailable = () => Object.assign(new Error("Choose an available account, model and effort."), { code: "CONFLICT" });

export function validateStoredSelection(pool: ProviderPool, choice: ModelSelection): ModelSelection {
  try {
    pool.validateSelection(choice);
    return choice;
  } catch (err: unknown) {
    if (choice.mode === "pinned" && choice.fallback &&
        pool.exhaustedAccounts(choice.primary.accountId).has(choice.fallback.accountId)) {
      const stripped: ModelSelection = { ...choice, fallback: null };
      pool.validateSelection(stripped);
      return stripped;
    }
    throw err;
  }
}

export function pickModel(
  pool: ProviderPool | undefined,
  state: SelectionState,
  role: "worker" | "lead" | "spec",
  exhaustedId?: string,
  /** The model whose own limit was hit, when the account as a whole was not limited. */
  limitedModel?: string
): ModelPick {
  const choice = state.nextSelection ?? state.selection;
  if (choice.mode === "auto") return { kind: "auto" };
  if (!pool) throw unavailable();
  let effectiveChoice: ModelSelection;
  try {
    effectiveChoice = validateStoredSelection(pool, choice);
  } catch (err: unknown) {
    // A queued task waits for another choice instead of failing.
    throw Object.assign(err as Error, { choiceUnavailable: true });
  }
  const effectiveState = effectiveChoice === choice
    ? state
    : state.nextSelection
      ? { ...state, nextSelection: effectiveChoice }
      : { ...state, selection: effectiveChoice, activeSlot: state.activeSlot === "fallback" ? null : state.activeSlot };

  const pending = effectiveState.nextSelection?.mode === "pinned" ? effectiveState.nextSelection.primary : null;
  const spared = limitedModel !== undefined && pending !== null && pending.accountId === exhaustedId &&
    !sameModelQuota(pending.model, limitedModel);
  const exhausted = exhaustedId === undefined || spared ? undefined : pool.exhaustedAccounts(exhaustedId);
  const decision = decideTarget(effectiveState, (target) => pool.checkTarget(target, role), exhausted);
  if (decision === "pause") return { kind: "pause" };
  if (decision === "invalid" || decision === "auto") throw unavailable();

  const slot = decision === "wait" ? (effectiveState.nextSelection ? "primary" : effectiveState.activeSlot ?? "primary") : decision;
  const target = effectiveChoice.mode === "pinned" ? effectiveChoice[slot] : null;
  const membership = target && pool.getMembership(target.accountId);
  if (!target || !membership) throw unavailable();
  return decision === "wait" ? { kind: "wait", target, membership } : { kind: "ready", slot, target, membership };
}

/** Use the state snapshot passed to pickModel and save changes against its revision. */
export function activated(state: SelectionState, pick: Extract<ModelPick, { kind: "ready" | "auto" }>): SelectionState {
  const activeSlot = pick.kind === "ready" ? pick.slot : null;
  if (state.nextSelection === null && state.activeSlot === activeSlot) return state;
  return {
    selection: state.nextSelection ?? state.selection,
    activeSlot,
    nextSelection: null,
    revision: state.revision + 1
  };
}
