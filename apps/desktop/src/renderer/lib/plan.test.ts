import { describe, expect, it } from "vitest";
import type { DryRunPreview, ModelCatalog } from "@acp/shared";
import { plannedInput, taskInput } from "./plan";
import { chooseModelTarget, choosePrimaryTarget, completeModelDraft, describeModelChoice } from "./model-picker";

it("omits inherited choice but sends explicit Auto", () => {
  const base = { prompt: "Fix it", profile: "quick_fix" };
  expect(taskInput(" Fix it ", "quick_fix")).toStrictEqual(base);
  const input = { workspaceId: "w", ...taskInput("Fix it", "quick_fix", { mode: "auto" }) };
  expect(input.selection).toEqual({ mode: "auto" });
  const preview = { selectedMembershipId: "a", waits: false } as DryRunPreview;
  expect(plannedInput(input, preview)).toStrictEqual(input);
  const inherited = { workspaceId: "w", chatSessionId: "chat", ...taskInput("Fix it", "quick_fix") };
  expect(plannedInput(inherited, preview)).toStrictEqual(inherited);
});

const pickerCatalog: ModelCatalog = [
  {
    accountId: "codex", adapter: "codex-cli", backupAccountIds: ["other"],
    models: [
      { model: "gpt-6.2-sol", efforts: ["high", "max"] },
      { model: "gpt-6-luna", efforts: ["high", "xhigh"] }
    ]
  },
  {
    accountId: "alias", adapter: "codex-cli", backupAccountIds: ["other"],
    models: [{ model: "gpt-6.2-sol", efforts: ["max"] }]
  },
  {
    accountId: "other", adapter: "claude-code", backupAccountIds: ["codex", "alias"],
    models: [{ model: "claude-sonnet-5-6", efforts: ["high"] }]
  }
];
const pinnedChoice = {
  mode: "pinned", primary: { accountId: "codex", model: "gpt-6.2-sol", reasoningEffort: "max" }, fallback: null
} as const;

describe("model picker", () => {
  it("changing model clears incompatible effort", () => {
    const primary = chooseModelTarget(pickerCatalog, pinnedChoice.primary, { model: "gpt-6-luna" });

    expect(primary).toEqual({ accountId: "codex", model: "gpt-6-luna", reasoningEffort: "" });
    expect(completeModelDraft(pickerCatalog, { ...pinnedChoice, primary })).toBeNull();
    expect(completeModelDraft(pickerCatalog, {
      ...pinnedChoice, primary: chooseModelTarget(pickerCatalog, primary, { reasoningEffort: "xhigh" })
    })).toEqual({
      mode: "pinned", primary: { accountId: "codex", model: "gpt-6-luna", reasoningEffort: "xhigh" }, fallback: null
    });
  });

  it("preserves effort supported by the replacement model", () => {
    expect(chooseModelTarget(pickerCatalog, { ...pinnedChoice.primary, reasoningEffort: "high" }, { model: "gpt-6-luna" }))
      .toEqual({ accountId: "codex", model: "gpt-6-luna", reasoningEffort: "high" });
  });

  it("a removed account stays visible as unavailable", () => {
    expect(describeModelChoice(pickerCatalog.slice(1), pinnedChoice, { codex: "Codex Primary" }))
      .toEqual({ text: "Codex Primary · gpt-6.2-sol · Max", unavailable: true });
  });

  it("a removed model stays visible as unavailable", () => {
    const retired = { ...pinnedChoice, primary: { ...pinnedChoice.primary, model: "retired-model" } };
    expect(describeModelChoice(pickerCatalog, retired, {}))
      .toEqual({ text: "codex · retired-model · Max", unavailable: true });
  });

  it("requires a new backup when the primary shares its limit", () => {
    const draft = {
      ...pinnedChoice,
      fallback: { accountId: "alias", model: "gpt-6.2-sol", reasoningEffort: "max" }
    } as const;
    const updated = choosePrimaryTarget(pickerCatalog, {
      ...draft, primary: { accountId: "other", model: "claude-sonnet-5-6", reasoningEffort: "high" }
    }, { accountId: "codex" });

    expect(updated.fallback).toEqual({ accountId: "", model: "", reasoningEffort: "" });
    expect(completeModelDraft(pickerCatalog, updated)).toBeNull();
  });

  it("keeps a backup that can still be used with the replacement primary", () => {
    const draft = {
      ...pinnedChoice,
      fallback: { accountId: "other", model: "claude-sonnet-5-6", reasoningEffort: "high" }
    } as const;
    expect(completeModelDraft(pickerCatalog, choosePrimaryTarget(pickerCatalog, draft, { accountId: "alias" })))
      .toEqual({ ...draft, primary: { ...draft.primary, accountId: "alias" } });
  });

  it("rejects a backup that shares the primary account's limit", () => {
    expect(completeModelDraft(pickerCatalog, {
      ...pinnedChoice,
      fallback: { accountId: "alias", model: "gpt-6.2-sol", reasoningEffort: "max" }
    })).toBeNull();
  });
});
