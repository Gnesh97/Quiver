import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderMembershipConfig } from "@acp/shared";
import { cliSkillRoots, discoverCliSkills } from "./skill-discovery.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

function tempHome(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-disc-")));
  tmpDirs.push(dir);
  return dir;
}

function skill(dir: string, name = path.basename(dir)): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: About ${name}\n---\nBody of ${name}\n`);
  return dir;
}

function link(target: string, at: string): void {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
}

const account = (id: string, codexHome?: string): ProviderMembershipConfig =>
  ({ id, adapter: "codex-cli", codexHome } as ProviderMembershipConfig);

function snapshot(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[])
    .map((rel) => `${rel}:${fs.lstatSync(path.join(dir, rel)).mtimeMs}`)
    .sort();
}

describe("CLI skill discovery", () => {
  it("finds skills in every CLI folder and in an account's own codex home", async () => {
    const home = tempHome();
    skill(path.join(home, ".claude/skills/a-claude"));
    skill(path.join(home, ".codex/skills/b-codex"));
    skill(path.join(home, "work-codex/skills/c-account"));
    skill(path.join(home, ".agents/skills/d-agents"));
    skill(path.join(home, ".gemini/skills/e-gemini"));
    skill(path.join(home, ".gemini/config/skills/f-config"));
    skill(path.join(home, ".gemini/antigravity-cli/skills/g-agy"));
    skill(path.join(home, ".codex/skills/.system"), "system");
    fs.writeFileSync(path.join(home, ".agents/skills/README.md"), "not a skill");

    const roots = cliSkillRoots([account("one", "~/work-codex")], home, {});
    const found = await discoverCliSkills(roots);

    expect(found.map((s) => s.name).sort()).toEqual(["a-claude", "b-codex", "c-account", "d-agents", "e-gemini", "f-config", "g-agy"]);
    expect(roots.find((r) => r.root === path.join(home, "work-codex", "skills"))).toMatchObject({
      adapters: ["codex-cli"],
      profileHome: path.join(home, "work-codex")
    });
    expect(found.find((s) => s.name === "d-agents")?.nativeAdapters.sort()).toEqual(["antigravity-cli", "codex-cli"]);
    expect(found.every((s) => s.choice === "pending" && s.error === null)).toBe(true);
    const moved = cliSkillRoots([], home, { CLAUDE_CONFIG_DIR: path.join(home, "cc") });
    expect(moved[0]!.root).toBe(path.join(home, "cc", "skills"));
  });

  it("scopes CLI roots to each profile and deduplicates matching homes", () => {
    const home = tempHome();
    const claude = (id: string, claudeConfigDir?: string) =>
      ({ id, adapter: "claude-code", claudeConfigDir } as ProviderMembershipConfig);
    const roots = cliSkillRoots([
      claude("default"),
      claude("matching", "~/.claude"),
      claude("work", "~/work-claude"),
      claude("duplicate", "~/work-claude"),
      account("default-codex", "~/.codex")
    ], home, {});

    expect(roots.filter((r) => r.profileHome)).toEqual([
      { root: path.join(home, ".claude", "skills"), adapters: ["claude-code"], profileHome: path.join(home, ".claude") },
      { root: path.join(home, "work-claude", "skills"), adapters: ["claude-code"], profileHome: path.join(home, "work-claude") },
      { root: path.join(home, ".codex", "skills"), adapters: ["codex-cli"], profileHome: path.join(home, ".codex") }
    ]);
  });

  it.runIf(process.platform === "win32")("deduplicates profile homes across Windows path casing", () => {
    const home = tempHome();
    const roots = cliSkillRoots([
      { id: "c", adapter: "claude-code", claudeConfigDir: "~/.CLAUDE" } as ProviderMembershipConfig,
      account("x", "~/.CODEX")
    ], home, {});
    expect(roots.filter((r) => r.profileHome).map((r) => r.profileHome)).toEqual([
      path.join(home, ".claude"),
      path.join(home, ".codex")
    ]);
  });

  it("lists a linked skill once for both CLIs", async () => {
    const home = tempHome();
    const real = skill(path.join(home, ".agents/skills/shared"));
    link(real, path.join(home, ".claude/skills/shared"));
    link(path.join(home, "gone"), path.join(home, ".claude/skills/dangling"));
    fs.mkdirSync(path.join(home, ".claude/skills/empty"));

    const found = await discoverCliSkills(cliSkillRoots([], home, {}));

    const shared = found.filter((s) => s.name === "shared");
    expect(shared).toHaveLength(1);
    expect(shared[0]!.realPath).toBe(real);
    expect(shared[0]!.nativeAdapters.sort()).toEqual(["antigravity-cli", "claude-code", "codex-cli"]);
    expect(shared[0]!.roots).toHaveLength(2);
    expect(shared[0]!.entries).toHaveLength(2);
    expect(found.find((s) => s.name === "dangling")?.error).toBe(
      "This skill folder was not found. If it is a link, the folder it points to was moved or deleted."
    );
    expect(found.find((s) => s.name === "empty")?.error).toBeTruthy();
  });

  it("never writes while discovering", async () => {
    const home = tempHome();
    const real = skill(path.join(home, ".agents/skills/shared"));
    link(real, path.join(home, ".claude/skills/shared"));
    const before = snapshot(home);

    await discoverCliSkills(cliSkillRoots([], home, {}));

    expect(snapshot(home)).toEqual(before);
  });
});
