import type { ModelCatalog, ModelSelection } from "@acp/shared";
import { expect, it } from "vitest";
import { chooseChatModel } from "./model-picker";

const catalog: ModelCatalog = [
  { accountId: "a", adapter: "codex-cli", backupAccountIds: ["b"], models: [
    { model: "wide", efforts: ["low", "medium", "high"] },
    { model: "short", efforts: ["low", "medium"] },
    { model: "single", efforts: ["low"] }
  ] },
  { accountId: "b", adapter: "claude-code", backupAccountIds: [], models: [{ model: "wide", efforts: ["high"] }] }
];
const fallback = { accountId: "b", model: "wide", reasoningEffort: "high" } as const;
const current: ModelSelection = {
  mode: "pinned", primary: { accountId: "a", model: "wide", reasoningEffort: "high" }, fallback
};

it("keeps supported effort, otherwise prefers medium then the first effort", () => {
  expect(chooseChatModel(catalog, current, { accountId: "a", model: "wide" })).toEqual(current);
  expect(chooseChatModel(catalog, current, { accountId: "a", model: "short" })).toEqual({
    mode: "pinned", primary: { accountId: "a", model: "short", reasoningEffort: "medium" }, fallback
  });
  expect(chooseChatModel(catalog, { mode: "auto" }, { accountId: "a", model: "single" })).toEqual({
    mode: "pinned", primary: { accountId: "a", model: "single", reasoningEffort: "low" }, fallback: null
  });
});

it("drops incompatible or retired backups and rejects missing models", () => {
  expect(chooseChatModel(catalog, current, fallback)).toEqual({ mode: "pinned", primary: fallback, fallback: null });
  expect(chooseChatModel(catalog.slice(0, 1), current, current.primary)).toEqual({ ...current, fallback: null });
  expect(chooseChatModel(catalog, current, { accountId: "a", model: "missing" })).toBeNull();
});

it("applies a requested effort and preserves a valid backup", () => {
  expect(chooseChatModel(catalog, current, current.primary, "low")).toEqual({
    ...current, primary: { ...current.primary, reasoningEffort: "low" }
  });
});
