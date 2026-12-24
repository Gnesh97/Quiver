import { describe, expect, it } from "vitest";
import { pillLabel, taskInput } from "./plan";

describe("taskInput", () => {
  it("leaves the account and the override out when the pill says Auto", () => {
    expect(taskInput("  Fix it  ", "quick_fix", {})).toStrictEqual({ prompt: "Fix it", profile: "quick_fix" });
  });

  it("sends the effort alone when only the effort is picked", () => {
    expect(taskInput("Fix it", "quick_fix", { effort: "high" })).toStrictEqual({ prompt: "Fix it", profile: "quick_fix", override: { effort: "high" } });
  });

  it("sends every pick", () => {
    expect(taskInput("Fix it", "deep_debug", { membershipId: "codex", tier: "frontier", effort: "max" })).toStrictEqual({
      prompt: "Fix it", profile: "deep_debug", membershipId: "codex", override: { tier: "frontier", effort: "max" }
    });
  });
});

describe("pillLabel", () => {
  it("says Auto until something is picked", () => expect(pillLabel({}, [])).toBe("Auto"));
  it("names what is picked", () => {
    expect(pillLabel({ membershipId: "codex", tier: "fast", effort: "low" }, [{ membershipId: "codex", label: "Codex" }])).toBe("Codex, fast, low effort");
  });
});
