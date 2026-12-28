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
  try {
    pool.validateSelection(choice);
  } catch (err: unknown) {
    // A queued task waits for another choice instead of failing.
    throw Object.assign(err as Error, { choiceUnavailable: true });
  }

  const pending = state.nextSelection?.mode === "pinned" ? state.nextSelection.primary : null;
  const spared = limitedModel !== undefined && pending !== null && pending.accountId === exhaustedId &&
    !sameModelQuota(pending.model, limitedModel);
  const exhausted = exhaustedId === undefined || spared ? undefined : pool.exhaustedAccounts(exhaustedId);
  const decision = decideTarget(state, (target) => pool.checkTarget(target, role), exhausted);
  if (decision === "pause") return { kind: "pause" };
  if (decision === "invalid" || decision === "auto") throw unavailable();

  const slot = decision === "wait" ? (state.nextSelection ? "primary" : state.activeSlot ?? "primary") : decision;
  const target = choice[slot];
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
