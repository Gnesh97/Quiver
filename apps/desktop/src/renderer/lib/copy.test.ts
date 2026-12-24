import { describe, expect, it } from "vitest";
import type { ProviderState } from "@acp/shared";
import { accountLabel, errorText, handoffText, taskStatusLabel } from "./copy";

const now = Date.parse("2026-01-01T00:00:00Z");
const account = (patch: Partial<ProviderState>) =>
  ({ label: "Codex", enabled: true, healthStatus: "healthy", cooldownUntil: null, ...patch }) as ProviderState;

describe("copy", () => {
  it("names task states in plain words", () => {
    expect(taskStatusLabel("running")).toEqual({ label: "Working", tone: "working" });
    expect(taskStatusLabel("needs_approval")).toEqual({ label: "Needs your approval", tone: "attention" });
    expect(taskStatusLabel("verifying")).toEqual({ label: "Running checks", tone: "working" });
    expect(taskStatusLabel("ready_to_merge")).toEqual({ label: "Ready to merge", tone: "ready" });
  });

  it("describes an account by what the user can do with it", () => {
    expect(accountLabel(account({}), now)).toBe("Codex · Ready");
    expect(accountLabel(account({ healthStatus: "cooldown", cooldownUntil: "2026-01-01T00:04:00Z" }), now)).toBe("Codex · Limit resets in 4m");
    expect(accountLabel(account({ healthStatus: "cooldown", cooldownUntil: "2026-01-01T00:00:40Z" }), now)).toBe("Codex · Limit resets in 40s");
    expect(accountLabel(account({ healthStatus: "unavailable" }), now)).toBe("Codex · Not available");
    expect(accountLabel(account({ enabled: false }), now)).toBe("Codex · Off");
  });

  it("explains a switch between accounts", () => {
    expect(handoffText("Codex", "Claude")).toBe("Codex hit its usage limit. Claude is continuing the task.");
  });

  it("keeps the raw text of an unknown error in the details", () => {
    expect(errorText("EBOOM at x (500)")).toEqual({ title: "Something went wrong", action: "Try again. If it keeps happening, see the details.", details: "EBOOM at x (500)" });
  });

  it("says what to do when the background service cannot be reached", () => {
    expect(errorText("Failed to fetch").title).toBe("The background service did not answer");
  });

  it.todo("shows no internal jargon in user-visible text (switched on in Task 16)");
});
