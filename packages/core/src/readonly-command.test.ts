import { describe, expect, it } from "vitest";
import { isReadOnlyInspectCommand, LEAD_READONLY_ALLOW_RULES } from "./readonly-command.js";

const versions = [
  "node -v", "node --version", "pnpm -v", "pnpm --version", "npm -v", "npm --version",
  "python --version", "python3 --version", "go version", "rustc --version", "cargo --version",
  "git --version", "rg --version"
];

describe("read-only inspection", () => {
  it("scopes shell permissions to individual commands", () => {
    expect([...LEAD_READONLY_ALLOW_RULES].sort()).toEqual(["Bash", "PowerShell"].flatMap((shell) =>
      versions.map((command) => `${shell}(${command})`)).sort());
  });

  it.each(versions)("allows %j", (command) => {
    expect(isReadOnlyInspectCommand(command)).toBe(true);
  });

  it.each([
    "git status", "git diff", "git log", "git show HEAD", "git branch", "git branch --list",
    "git rev-parse HEAD", "git ls-files", "rg foo", "find .", "ls", "dir", "cat .env",
    "head a", "tail a", "wc a", "file a", "stat a", "Get-ChildItem", "Get-Content a",
    "node -v && cat .env", "git --version > file", "npm -v | rg foo", "go version; ls",
    "node -v\nls", "node -v # comment", "node -v\n", "node --version &", "git --version < file",
    "", "  ", "ls; pwd", "ls | cat", "ls && pwd", "ls &", "ls > x", "cat < x",
    "ls $(pwd)", "ls `pwd`", "ls\n", "ls\r", "ls\0", "rg 'unfinished", 'cat "unfinished',
    "git", "git add .", "git -c core.pager=x log", "git -C src status", "git --config-env=x=y diff",
    "git --exec-path=x status", "git --git-dir=x status", "git --work-tree=x status",
    "git branch new-branch", "git branch --list -D x", "git show --output=x", "git diff --output x",
    "git log --ext-diff", "git show --textconv", 'git diff "--output=x"', "git diff --out=x",
    "rg --pre=sh x", "rg --pre sh x", "rg --pre-glob=*.ts x", "rg --pre-glob x",
    "rg --p're'=sh x", "rg --p\\re=sh x", "rg -o x", "cat --output=x", "Get-Content -Stream x",
    "git diff --out\\put=x", "find . -ex\\ec", '"cat" .env', "cat .e\\nv",
    "rm -rf .", "npm test", "node -e x", "node -v x", "python -v", "go version x",
    "git --version x", "rg --version x", "ls (Remove-Item x)"
  ])("rejects %j", (command) => {
    expect(isReadOnlyInspectCommand(command)).toBe(false);
  });

  it.each(["-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy", "-f",
    "--force", "--set-upstream-to", "-u", "--unset-upstream", "--edit-description"
  ])("rejects git branch %s", (flag) => {
    expect(isReadOnlyInspectCommand("git branch " + flag)).toBe(false);
  });

  it.each(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fls", "-fprint", "-fprint0", "-fprintf"
  ])("rejects find %s", (action) => {
    expect(isReadOnlyInspectCommand("find . " + action)).toBe(false);
  });
});
