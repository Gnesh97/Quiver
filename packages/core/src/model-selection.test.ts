import { describe, expect, it } from "vitest";
import { initialSelectionState, ModelEffortsSchema, selectionSchema, type ModelSelection } from "@acp/shared";
import { buildModelCatalog, changeSelection, decideTarget, resolveSelection } from "./model-selection.js";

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
  it("rejects Luna max and accepts Luna xhigh with Haiku as backup", () => {
    const schema = selectionSchema(buildModelCatalog(accounts));
    expect(schema.parse(pin)).toEqual(pin);
    expect(schema.safeParse({ ...pin, primary: { ...primary, reasoningEffort: "max" } }).success).toBe(false);
    for (const accountId of ["one", "off", "missing", "agy"]) {
      expect(schema.safeParse({ ...pin, primary: { ...fallback, accountId }, fallback: null }).success).toBe(false);
    }
    expect(schema.safeParse({ ...pin, fallback: { ...fallback, model: primary.model } }).success).toBe(false);
  });

  it("rejects an alias of the same account without publishing its home", () => {
    const catalog = buildModelCatalog(accounts);
    expect(JSON.stringify(catalog)).not.toContain("home-a");
    expect(catalog.map((a) => a.accountId)).toEqual(["one", "alias", "other", "two"]);
    const schema = selectionSchema(catalog);
    const backup = (accountId: string) => ({ ...pin, fallback: { ...primary, accountId } });
    expect(schema.safeParse(backup("alias")).success).toBe(false);
    expect(schema.parse(backup("other"))).toEqual(backup("other"));
  });

  it("only narrows verified options and leaves Antigravity on Auto", () => {
    for (const [adapter, model, efforts] of [
      ["codex-cli", "gpt-6-luna", ["max"]], ["codex-cli", "gpt-6.3-astra", ["low"]],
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
    expect(decideTarget(changed, ready, "one")).toBe("fallback");
    expect(decideTarget(changed, () => "limited", "one")).toBe("pause");
    expect(decideTarget(changeSelection(state, { ...pin, fallback: null }, true), ready, "one")).toBe("pause");
    expect(decideTarget(changeSelection(state, { ...pin, primary: fallback, fallback: null }, true), ready, "one")).toBe("primary");
  });

  it("never tries a third account or silently goes back to primary", () => {
    const state = initialSelectionState(pin);
    expect(decideTarget(state, () => "busy")).toBe("wait");
    expect(decideTarget(state, () => "unavailable")).toBe("invalid");
    expect(decideTarget(state, (t) => t === primary ? "limited" : "busy")).toBe("pause");
    expect(decideTarget({ ...state, activeSlot: "fallback" }, ready)).toBe("fallback");
    expect(decideTarget({ ...state, activeSlot: "fallback" }, ready, "two")).toBe("pause");
  });
});
