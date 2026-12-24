import { describe, expect, it } from "vitest";
import { accountProblem, pillLabel, taskInput } from "./plan";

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

describe("accountProblem", () => {
  const providers = [{ membershipId: "codex", label: "Codex" }, { membershipId: "claude", label: "Claude" }];
  it("says that Run will not start when the picked account cannot take the task", () => {
    expect(accountProblem("codex", "claude", providers)).toBe("Codex cannot take a task right now, so Run will not start. Pick another account or Auto.");
    expect(accountProblem("codex", null, providers)).toBe("Codex cannot take a task right now, so Run will not start. Pick another account or Auto.");
  });
  it("says when no account at all can take it", () => expect(accountProblem(undefined, null, providers)).toBe("No AI account is ready, so Run will not start."));
  it("is silent when the account is fine", () => {
    expect(accountProblem("codex", "codex", providers)).toBeNull();
    expect(accountProblem(undefined, "claude", providers)).toBeNull();
  });
});

describe("pillLabel", () => {
  it("says Auto until something is picked", () => expect(pillLabel({}, [])).toBe("Auto"));
  it("names what is picked", () => {
    expect(pillLabel({ membershipId: "codex", tier: "fast", effort: "low" }, [{ membershipId: "codex", label: "Codex" }])).toBe("Codex, fast, low effort");
  });
});
