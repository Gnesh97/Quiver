import type { ModelCatalog, ModelSelection } from "@acp/shared";
import { expect, it } from "vitest";
import { chatEfforts, chooseChatModel, modelFamily, modelName } from "./model-picker";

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

it("shows Low, Medium and High, plus any higher level the model offers", () => {
  expect(chatEfforts(undefined)).toEqual(["low", "medium", "high"]);
  expect(chatEfforts(["low", "medium", "high"])).toEqual(["low", "medium", "high"]);
  expect(chatEfforts(["xhigh", "max"])).toEqual(["low", "medium", "high", "xhigh", "max"]);
});

it.each([
  ["gpt-6.3-astra", "6.3 Astra"],
  ["claude-haiku-5-5", "Claude Haiku 5.5"],
  ["gemini-4-neon", "Gemini 4 Neon"],
  ["gemini-helium", "Gemini Helium"],
  ["custom-model-id", "custom-model-id"]
])("displays %s as %s", (id, label) => {
  expect(modelName(id)).toBe(label);
});

it("files a model under the family its name says", () => {
  expect(["gpt-6.2-sol", "claude-opus-5-6", "gemini-4-neon", "gemini-helium", "something-else"].map(modelFamily))
    .toEqual(["GPT", "Claude", "Gemini", "Gemini", "Other"]);
});
