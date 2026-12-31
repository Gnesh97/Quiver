import { describe, expect, it } from "vitest";
import { buildCliSettingsPayload } from "./deny-settings.js";

type Payload = { permissions: { allow?: string[]; deny?: string[] } };
const rules = (adapterId: string, inspect: boolean) =>
  (buildCliSettingsPayload(adapterId, [], undefined, [], [], undefined, { inspect }) as Payload).permissions;

// agy takes a regex rule as a match of the whole command line.
const agyMatch = (list: string[] | undefined, command: string) => (list ?? []).some((rule) => {
  const source = /^command\(regex:(.*)\)$/.exec(rule)?.[1];
  return source !== undefined && new RegExp(`^(?:${source})$`).test(command);
});

describe("task worker command rules", () => {
  it("lets Claude inspect without asking and refuses push, hard reset and clean", () => {
    const { allow, deny } = rules("claude-code", true);
    expect(allow).toEqual(expect.arrayContaining(["Bash(git status:*)", "PowerShell(git status:*)", "Bash(ls:*)"]));
    expect(deny).toEqual(expect.arrayContaining(["Bash(git push:*)", "Bash(git reset --hard:*)", "PowerShell(git clean:*)"]));
    expect(allow!.some((rule) => /\((rg|cat)\b/.test(rule))).toBe(false);
  });

  it("matches agy inspect commands as whole lines", () => {
    const { allow, deny } = rules("antigravity-cli", true);
    for (const command of ["git status", "git status --short", "git log --oneline -5", "git branch -a", "ls src"]) {
      expect(agyMatch(allow, command), command).toBe(true);
    }
    for (const command of ["git push", "git status; git push", "git branch -D main", "git status > out.txt", "node -e 1"]) {
      expect(agyMatch(allow, command), command).toBe(false);
    }
    for (const command of ["git push origin HEAD", "git reset --hard HEAD~1", "git clean -fdx", "git status; git push", "git diff --no-index .env NUL", "git log --output=x"]) {
      expect(agyMatch(deny, command), command).toBe(true);
    }
    expect(agyMatch(deny, "git diff --stat")).toBe(false);
  });

  it("keeps the refusals but not the inspect list outside Auto-edit", () => {
    const { allow, deny } = rules("claude-code", false);
    expect(allow).toBeUndefined();
    expect(deny).toContain("Bash(git push:*)");
  });

  it("adds nothing for Codex", () => {
    expect(buildCliSettingsPayload("codex-cli", [], undefined, [], [], undefined, { inspect: true })).toBeNull();
  });
});
