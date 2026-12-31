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
    for (const command of ["git status", "git status --short", "git branch -a", "ls src"]) {
      expect(agyMatch(allow, command), command).toBe(true);
    }
    for (const command of ["git push", "git status; git push", "git branch -D main", "git status > out.txt", "node -e 1", "git status --short\nls"]) {
      expect(agyMatch(allow, command), command).toBe(false);
    }
    for (const command of [
      "git push origin HEAD", "git reset --hard HEAD~1", "git clean -fdx", "git status; git push",
      "git diff --no-index .env NUL", "git diff-index --output=report.txt HEAD"
    ]) {
      expect(agyMatch(deny, command), command).toBe(true);
    }
    expect(agyMatch(deny, "git status -- log")).toBe(false);
  });

  it.each(["ruff check --output-format concise", "pandoc --output report.html report.md", "git status -- --output-format"])(
    "honors the exact Antigravity approval for %s", (command) => {
      const { permissions: { allow, deny } } = buildCliSettingsPayload(
        "antigravity-cli", [], undefined, [], [command], undefined, { inspect: true }
      ) as Payload;
      expect(allow).toContain(`command(${command})`);
      expect(agyMatch(deny, command)).toBe(false);
    });

  it.each(["git diff", "git log", "git show"])("lets the Claude hook inspect %s", (command) => {
    const claude = rules("claude-code", true);
    for (const tool of ["Bash", "PowerShell"]) {
      expect(claude.allow).toContain(`${tool}(${command}:*)`);
      expect(claude.deny).not.toContain(`${tool}(${command}:*)`);
    }
  });

  it("allows only metadata output for Antigravity history commands", () => {
    const { allow, deny } = rules("antigravity-cli", true);
    for (const command of [
      "git log", "git log --oneline -n 20", "git log --stat", "git log --name-status --since=2026-01-01",
      "git log -5 --oneline main..HEAD", "git log -Gsecret", "git log -S secret --stat",
      "git show --stat HEAD~1", "git show abc1234 --name-only",
      "git diff --stat", "git diff --name-only", "git diff --name-status origin/main", "git diff --cached --stat"
    ]) {
      expect(agyMatch(allow, command), command).toBe(true);
      expect(agyMatch(deny, command), command).toBe(false);
    }
    for (const command of [
      "git diff", "git show", "git show HEAD", "git show --oneline HEAD", "git show --stat HEAD:secret",
      "git show HEAD:secret --name-only", "git show --stat :0:secret", "git cat-file -p HEAD:secret",
      "git -C . diff --stat", "git -c diff.external=cat log", "git log --pat", "git log --sta",
      "git log --stat -p", "git log --oneline -n20p", "git log --name-only --patch-with-stat",
      "git log -Gsecret -p", "git log -S secret --patch", "git log -G --patch",
      "git show --stat -c", "git diff --stat -U2", "git diff --name-only --word-diff", "git diff --stat --unknown",
      "git log --since=--patch", "git log --format=%B", "git log --stat --", "git log --stat\nls",
      "git log\r\ngit show", "git log; git show", "git log | cat", "git log > out", "git log && git show",
      "git log --since=$(cat .env)", "git log `cat`", "git log *", "git log 'HEAD'", "git log HEAD:secret"
    ]) {
      expect(agyMatch(allow, command), command).toBe(false);
    }
  });

  it("keeps exact Antigravity approvals from bypassing the history rules", () => {
    const commands = ["git log -p", "git show HEAD:secret", "git -C . diff", "git cat-file -p HEAD:secret"];
    const { permissions: { allow, deny } } = buildCliSettingsPayload(
      "antigravity-cli", [], undefined, [], commands, undefined, { inspect: true }
    ) as Payload;
    for (const command of commands) {
      expect(agyMatch(deny, command) || !allow!.includes(`command(${command})`), command).toBe(true);
    }
  });

  it("keeps the refusals but not the inspect list outside Auto-edit", () => {
    const { allow, deny } = rules("claude-code", false);
    expect(allow).toBeUndefined();
    expect(deny).toContain("Bash(git push:*)");
    expect(deny).not.toContain("Bash(git diff:*)");
    expect(agyMatch(rules("antigravity-cli", false).deny, "git diff")).toBe(false);
  });

  it("adds nothing for Codex", () => {
    expect(buildCliSettingsPayload("codex-cli", [], undefined, [], [], undefined, { inspect: true })).toBeNull();
  });
});
