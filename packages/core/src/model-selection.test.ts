import { describe, expect, it } from "vitest";
import { initialSelectionState, ModelEffortsSchema, selectionSchema, type ModelSelection } from "@acp/shared";
import { buildModelCatalog, changeSelection, decideTarget, exhaustedAccounts, resolveSelection } from "./model-selection.js";

const primary = { accountId: "one", model: "gpt-6-luna", reasoningEffort: "xhigh" } as const;
const fallback = { accountId: "two", model: "claude-haiku-5-5", reasoningEffort: "max" } as const;
const pin = { mode: "pinned", primary, fallback } as const;
const auto: ModelSelection = { mode: "auto" };
const accounts = [
  { id: "one", adapter: "codex-cli", enabled: true, quotaKey: "home-a" },
  { id: "alias", adapter: "codex-cli", enabled: true, quotaKey: "home-a" },
  { id: "other", adapter: "codex-cli", enabled: true, quotaKey: "home-b" },
  { id: "two", adapter: "claude-code", enabled: true },
  { id: "off", adapter: "claude-code", enabled: false },
  { id: "agy", adapter: "antigravity-cli", enabled: true }
];
const ready = () => "ready" as const;

describe("manual catalog", () => {
  it("lists models strongest first within each account", () => {
    const catalog = buildModelCatalog(accounts);
    const models = (id: string) => catalog.find(account => account.accountId === id)?.models.map(m => m.model);
    expect(models("one")).toEqual([
      "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.1-sol",
      "gpt-6-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-5.6-luna"
    ]);
    expect(models("two")).toEqual(["claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]);
    expect(models("agy")).toEqual([
      "gemini-4-carbon", "gemini-4-neon", "gemini-helium", "gemini-4-hydrogen", "claude-opus-5-5", "claude-sonnet-5-5"
    ]);
  });

  it("rejects Luna max and accepts Luna xhigh with Haiku as backup", () => {
    const schema = selectionSchema(buildModelCatalog(accounts));
    expect(schema.parse(pin)).toEqual(pin);
    expect(schema.safeParse({ ...pin, primary: { ...primary, reasoningEffort: "max" } }).success).toBe(false);
    for (const accountId of ["one", "off", "missing"]) {
      expect(schema.safeParse({ ...pin, primary: { ...fallback, accountId }, fallback: null }).success).toBe(false);
    }
    expect(schema.safeParse({ ...pin, fallback: { ...fallback, model: primary.model } }).success).toBe(false);
  });

  it("rejects an alias of the same account without publishing its home", () => {
    const catalog = buildModelCatalog(accounts);
    expect(JSON.stringify(catalog)).not.toContain("home-a");
    expect(catalog.map((a) => a.accountId)).toEqual(["one", "alias", "other", "two", "agy"]);
    const schema = selectionSchema(catalog);
    const backup = (accountId: string) => ({ ...pin, fallback: { ...primary, accountId } });
    expect(schema.safeParse(backup("alias")).success).toBe(false);
    expect(schema.parse(backup("other"))).toEqual(backup("other"));
  });

  it("offers GPT-6.3 Astra for Codex accounts with every Quiver effort", () => {
    const [codex] = buildModelCatalog(accounts);
    expect(codex?.models.find((m) => m.model === "gpt-6.3-astra")?.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("lets an Antigravity account be pinned with each model's own efforts", () => {
    const account = buildModelCatalog(accounts).find((a) => a.accountId === "agy");
    expect(account && Object.fromEntries(account.models.map((m) => [m.model, m.efforts.join()]))).toEqual({
      "gemini-4-neon": "low,medium,high,xhigh",
      "gemini-4-carbon": "low,medium,high",
      "gemini-helium": "low,medium,high,xhigh",
      "gemini-4-hydrogen": "low,medium,high,xhigh",
      "claude-opus-5-5": "low,medium,high",
      "claude-sonnet-5-5": "low,medium,high"
    });
  });

  it("still loads effort limits saved for a retired model, without offering it", () => {
    const saved = { "codex-cli": { "gpt-5.5": ["low"], "gpt-5.6-sol": ["low"], "gpt-5.6-terra": ["max"] } } as const;
    const restrictions = ModelEffortsSchema.parse(saved);
    const [codex] = buildModelCatalog(accounts, restrictions);
    expect(codex?.models.map((m) => m.model).filter((m) => m in saved["codex-cli"])).toEqual([]);
  });

  it("offers GPT-6.3 Astra only where the Codex CLI is new enough or its version is unknown", () => {
    const astra = (cliVersion?: string) => buildModelCatalog([{ ...accounts[0]!, cliVersion }])[0]!.models
      .some((m) => m.model === "gpt-6.3-astra");
    expect(["codex-cli 0.172.0", "codex-cli 0.176.9"].map(astra)).toEqual([false, false]);
    expect([undefined, "codex-cli 0.177.0", "codex-cli 0.180.0", "codex-cli 1.0.0", "unreadable"].map(astra))
      .toEqual([true, true, true, true, true]);
  });

  it("only narrows verified options", () => {
    for (const [adapter, model, efforts] of [
      ["codex-cli", "gpt-6-luna", ["max"]], ["codex-cli", "gpt-unknown", ["low"]],
      ["antigravity-cli", "unknown", ["low"]], ["claude-code", "claude-haiku-5-5", []]
    ] as const) expect(ModelEffortsSchema.safeParse({ [adapter]: { [model]: efforts } }).success).toBe(false);
    const schema = selectionSchema(buildModelCatalog(accounts, { "claude-code": { "claude-haiku-5-5": ["low"] } }));
    expect(schema.safeParse(pin).success).toBe(false);
    expect(schema.safeParse({ ...pin, fallback: { ...fallback, reasoningEffort: "low" } }).success).toBe(true);
    expect(schema.parse(auto)).toEqual(auto);
  });
});

describe("selection lifecycle", () => {
  it("explicit Auto clears inheritance", () => {
    expect(resolveSelection()).toEqual(auto);
    expect(resolveSelection(undefined, pin)).toEqual(pin);
    expect(resolveSelection(auto, pin)).toEqual(auto);
    expect(decideTarget(initialSelectionState(), ready)).toBe("auto");
  });

  it("changes idle choices immediately but defers running choices", () => {
    const state = initialSelectionState(pin);
    expect(changeSelection(state, auto, false)).toEqual({ ...initialSelectionState(), revision: 1 });
    expect(changeSelection(state, auto, true)).toEqual({ ...state, nextSelection: auto, revision: 1 });
    expect(state.nextSelection).toBeNull();
  });

  it("skips a lighter pending model on the exhausted account", () => {
    const state = initialSelectionState({ ...pin, primary: { ...primary, model: "gpt-6.2-sol" } });
    const changed = changeSelection(state, pin, true);
    expect(decideTarget(changed, ready)).toBe("primary");
    expect(decideTarget(changed, ready, exhaustedAccounts(accounts, "one"))).toBe("fallback");
    expect(decideTarget(changed, () => "limited", exhaustedAccounts(accounts, "one"))).toBe("pause");
    expect(decideTarget(changeSelection(state, { ...pin, fallback: null }, true), ready, exhaustedAccounts(accounts, "one"))).toBe("pause");
    expect(decideTarget(changeSelection(state, { ...pin, primary: fallback, fallback: null }, true), ready, exhaustedAccounts(accounts, "one"))).toBe("primary");
  });

  it("never tries a third account or silently goes back to primary", () => {
    const state = initialSelectionState(pin);
    expect(decideTarget(state, () => "busy")).toBe("wait");
    expect(decideTarget(state, () => "unavailable")).toBe("invalid");
    expect(decideTarget(state, (t) => t === primary ? "limited" : "busy")).toBe("pause");
    expect(decideTarget({ ...state, activeSlot: "fallback" }, ready)).toBe("fallback");
    expect(decideTarget({ ...state, activeSlot: "fallback" }, ready, exhaustedAccounts(accounts, "two"))).toBe("pause");
  });
});

it.each(["claude-code", "codex-cli"])("requires distinct known quota pools for %s backups", (adapter) => {
  const catalog = buildModelCatalog([
    { adapter, enabled: true, id: "one", quotaKey: "home-a" },
    { adapter, enabled: true, id: "alias", quotaKey: "home-a" },
    { adapter, enabled: true, id: "other", quotaKey: "home-b" },
    { adapter, enabled: true, id: "unknown" },
    { adapter, enabled: true, id: "also-unknown" }
  ]);
  expect(catalog.map((a) => a.backupAccountIds)).toEqual([
    ["other"], ["other"], ["one", "alias"], [], []
  ]);
});

it.each(["home-b", "home-a", undefined])("shares Antigravity quota with a second key of %s", (quotaKey) => {
  const adapter = "antigravity-cli";
  const catalog = buildModelCatalog([
    { adapter, enabled: true, id: "one", quotaKey: "home-a" },
    { adapter, enabled: true, id: "other", quotaKey }
  ]);
  expect(catalog.map((a) => a.backupAccountIds)).toEqual([[], []]);
});

it("applies a hard limit to a pending alias even before its next snapshot", () => {
  const next = { ...pin, primary: { ...primary, accountId: "alias" } };
  const changed = changeSelection(initialSelectionState(pin), next, true);
  const blocked = exhaustedAccounts(accounts, "one");
  expect(decideTarget(changed, ready, blocked)).toBe("fallback");
  expect(decideTarget({ ...changed, nextSelection: { ...next, fallback: null } }, ready, blocked)).toBe("pause");
  expect(decideTarget({ ...changed, nextSelection: { ...next, primary: { ...primary, accountId: "other" } } },
    ready, blocked)).toBe("primary");
});
