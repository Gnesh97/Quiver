import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SKILL_BUDGET_LIMIT, promptCost, type CliSkill, type SkillSummary } from "@acp/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { catalogBlock, listSkills, resolveCatalog, selectedBlock, skillCost } from "./skill-catalog.js";

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-skill-cat-")); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); });

const at = (...parts: string[]) => path.join(tmp, ...parts);

function skill(root: string, name: string, description = "Does a thing", body = "Body"): string {
  const dir = at(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);
  return dir;
}

function list(cli: { dir: string; roots: string[]; choice: CliSkill["choice"] }[] = []) {
  return listSkills({ builtin: at("builtin"), global: at("global"), project: at("project"), cli });
}

const open = { disabled: new Set<string>(), trusted: () => true, nativeRoots: [] as string[] };
const picked = (skills: SkillSummary[]) => skills.map((s) => `${s.scope}:${s.name}`);

describe("skill catalog", () => {
  it("lists the folder called like the skill before another that holds its name", async () => {
    skill("global", "mine");
    const copy = path.join(at("global"), "a-copy");
    fs.cpSync(path.join(at("global"), "mine"), copy, { recursive: true });
    const skills = await list();
    expect(skills.map((s) => path.basename(s.dir))).toEqual(["mine", "a-copy"]);
    expect(resolveCatalog(skills, open).map((s) => path.basename(s.dir))).toEqual(["mine"]);
  });

  it("lists a chosen skill's extra files with how to read them", async () => {
    const dir = skill("global", "extra");
    fs.mkdirSync(path.join(dir, "references"));
    fs.writeFileSync(path.join(dir, "references", "api.md"), "api");
    const [listed] = await list();
    const text = selectedBlock([{ name: "extra", body: "Body", dir, files: listed!.files }]);
    expect(text).toContain("## extra\nBody\n\nFiles in this skill:\n- references/api.md\n");
    expect(text).toContain(`Read one with get_skill_file("extra", "<path>"), or read ${dir}/<path> (read only).`);
    expect(text).not.toContain("- SKILL.md");
    expect(selectedBlock([{ name: "plain", body: "Body", dir, files: ["SKILL.md"] }])).not.toContain("get_skill_file");
    expect(selectedBlock([])).toBe("");
  });

  it("project wins over global, global over builtin", async () => {
    for (const root of ["builtin", "global", "project"]) skill(root, "all");
    for (const root of ["builtin", "global"]) skill(root, "two");
    const cli = [skill("cli", "two"), skill("cli", "one")].map((dir) => ({ dir, roots: [at("cli")], choice: "keep" as const }));
    skill("builtin", "one");
    const skills = await list(cli);
    expect(picked(resolveCatalog(skills, open))).toEqual(["project:all", "cli:one", "global:two"]);
    const off = new Set(["project:all", "global:two"]);
    expect(picked(resolveCatalog(skills, { ...open, disabled: off }))).toEqual(["global:all", "cli:one", "cli:two"]);
  });

  it("leaves out an untrusted project skill", async () => {
    skill("global", "same");
    skill("project", "same");
    skill("project", "ok");
    const skills = await list();
    const hash = skills.find((s) => s.name === "ok")!.hash;
    const trusted = (name: string, h: string) => name === "ok" && h === hash;
    expect(picked(resolveCatalog(skills, { ...open, trusted }))).toEqual(["project:ok", "global:same"]);
  });

  it("leaves a kept CLI skill out of its own CLI only", async () => {
    const dir = skill("cli", "kept");
    const skills = await list([{ dir, roots: [at("claude"), at("agents")], choice: "keep" }]);
    expect(picked(resolveCatalog(skills, { ...open, nativeRoots: [at("codex")] }))).toEqual(["cli:kept"]);
    expect(resolveCatalog(skills, { ...open, nativeRoots: [at("codex"), at("agents") + path.sep] })).toEqual([]);
  });

  it("leaves out ignored and undecided CLI skills", async () => {
    const skills = await list([
      { dir: skill("cli", "ignored"), roots: [at("cli")], choice: "ignore" },
      { dir: skill("cli", "undecided"), roots: [at("cli")], choice: "pending" }
    ]);
    expect(picked(skills)).toEqual(["cli:ignored", "cli:undecided"]);
    expect(resolveCatalog(skills, open)).toEqual([]);
  });

  it("one broken skill does not stop the others", async () => {
    skill("global", "good");
    fs.mkdirSync(at("global", "bad"));
    fs.writeFileSync(at("global", "bad", "SKILL.md"), "no frontmatter");
    fs.writeFileSync(at("global", "note.txt"), "not a skill");
    const skills = await list();
    expect(picked(skills)).toEqual(["global:bad", "global:good"]);
    expect(skills[0]).toMatchObject({ error: "SKILL.md has no frontmatter block", hash: "", cost: 0, files: [] });
    expect(picked(resolveCatalog(skills, open))).toEqual(["global:good"]);
  });

  it("lists a project skill with characters that cannot be seen as broken", async () => {
    const files: [string, string, string][] = [
      ["tags", "references/a.md", "one\ntwo\u{e0041}"], ["bidi", "a.md", "\u202eone"], ["name", "a\u200b.md", "x"]
    ];
    for (const root of ["project", "global"]) {
      for (const [name, file, text] of files) {
        const target = path.join(skill(root, name), file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
      }
      skill(root, "main", "Does a thing", "Body\u{e0041}");
      skill(root, "yaml", '"a\\u200bb"');
      skill(root, "emoji", "Does a thing", "Warning \u26a0\ufe0f");
    }
    const skills = await list();
    const errors = Object.fromEntries(skills.filter((s) => s.scope === "project").map((s) => [s.name, s.error]));
    const after = "Remove it to use this skill.";
    expect(errors).toEqual({
      tags: `"references/a.md" has a character that cannot be seen: U+E0041 on line 2. ${after}`,
      bidi: `"a.md" has a character that cannot be seen: U+202E on line 1. ${after}`,
      name: `The file name "a\\u{200B}.md" has a character that cannot be seen: U+200B on line 1. ${after}`,
      main: `"SKILL.md" has a character that cannot be seen: U+E0041 on line 5. ${after}`,
      yaml: `The description in "SKILL.md" has a character that cannot be seen: U+200B on line 1. ${after}`,
      emoji: null
    });
    // Also one that was allowed before.
    expect(resolveCatalog(skills, open).filter((s) => s.scope === "project").map((s) => s.name)).toEqual(["emoji"]);
  });

  it("cuts the catalog at 4000 characters and says how many are missing", () => {
    const header = '# Available skills\nRead a skill before you do work it describes: call get_skill("<name>"). If that tool is missing or fails, read /snap/<folder>/SKILL.md (read only).';
    expect(catalogBlock([{ name: "a", description: "Line one\n# two", hash: "h1" }], "/snap")).toEqual({
      text: `${header}\n- a: Line one # two [h1]`,
      omitted: 0
    });
    const secret = `sk-${"a".repeat(30)}`;
    expect(catalogBlock([{ name: "s", description: `${"x".repeat(100)} ${secret}`, hash: "h" }], "/snap").text).not.toContain("sk-a");
    const many = Array.from({ length: 60 }, (_, i) => ({ name: `s${i}`, description: "d".repeat(500), hash: "f".repeat(64) }));
    const { text, omitted } = catalogBlock(many, "/snap");
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(omitted).toBeGreaterThan(0);
    const lines = text.split("\n").filter((line) => line.startsWith("- "));
    expect(lines).toHaveLength(60 - omitted);
    expect(lines[0]).toBe(`- s0: ${"d".repeat(119)}… [${"f".repeat(64)}]`);
    expect(text.endsWith(`\n(${omitted} more skills are not listed.)`)).toBe(true);
    expect(catalogBlock([], "/snap")).toEqual({ text: "", omitted: 0 });
  });

  it("strips control characters from the catalog and the chosen skills", () => {
    const catalog = catalogBlock([{ name: "c", description: "a\u0000b\u0001c", hash: "h" }], "/snap").text;
    expect(catalog).toContain("- c: abc [h]");
    const text = selectedBlock([{ name: "c", body: "one\u0000\u001b\r\ttwo\nthree", dir: "/snap/h", files: ["SKILL.md"] }]);
    expect(text).toContain("## c\none\ttwo\nthree");
  });

  it("lets a kept CLI skill of the launching CLI keep its name from a builtin", async () => {
    for (const name of ["plain", "glob", "proj"]) skill("builtin", name);
    skill("global", "glob");
    skill("project", "proj");
    const cli = ["plain", "glob", "proj"].map((name) => ({ dir: skill("cli", name), roots: [at("cli")], choice: "keep" as const }));
    const own = resolveCatalog(await list(cli), { ...open, nativeRoots: [at("cli")] });
    expect(picked(own)).toEqual(["global:glob", "project:proj"]);
  });

  it("counts the cost with a snapshot path at least as long as the daemon's", async () => {
    const dir = skill("global", "extra");
    fs.writeFileSync(path.join(dir, "notes.md"), "n");
    const [listed] = await list();
    const worst = selectedBlock([{ name: "extra", body: "Body", dir: "x".repeat(300), files: listed!.files }]);
    expect(listed!.cost).toBe(promptCost(worst));
  });

  it("leaves file names that look like secrets out of a chosen skill's list", () => {
    const secret = `sk-${"a".repeat(30)}.txt`;
    const text = selectedBlock([{ name: "s", body: "Body", dir: "/snap/h", files: ["SKILL.md", "ok.md", secret] }]);
    expect(text).toContain("- ok.md");
    expect(text).not.toContain(secret);
    expect(selectedBlock([{ name: "s", body: "Body", dir: "/snap/h", files: ["SKILL.md", secret] }])).not.toContain("get_skill_file");
  });

  it("points at instructions that are too long for the prompt, and at files past the first 30", () => {
    const files = ["SKILL.md", ...Array.from({ length: 80 }, (_, i) => `ref/f${i}.md`)];
    const text = selectedBlock([{ name: "big", body: "word ".repeat(10_000), dir: "/snap/h", files }]);
    expect(text).toContain('get_skill("big")');
    expect(text).toContain("read /snap/h/SKILL.md");
    expect(text).not.toContain("word word");
    expect(text).toContain("- ref/f29.md\n(50 more;");
    expect(text).not.toContain("- ref/f30.md");
    expect(promptCost(text)).toBeLessThan(2_000);
  });

  it("never costs more than the budget for one skill, whatever its body length", () => {
    for (let length = SKILL_BUDGET_LIMIT - 800; length <= SKILL_BUDGET_LIMIT + 100; length += 7) {
      expect(skillCost("big", "x".repeat(length), ["SKILL.md", "a.md"])).toBeLessThanOrEqual(SKILL_BUDGET_LIMIT);
    }
  });

  it("drops the lowest priority skills first when the catalog is cut", () => {
    const entries = (["builtin", "cli", "global", "project"] as const).flatMap((scope) =>
      Array.from({ length: 6 }, (_, i) => ({ scope, name: `${scope}-${i}`, description: "d".repeat(120), hash: "f".repeat(64) }))
    );
    const { text, omitted } = catalogBlock(entries, "/snap");
    const shown = (scope: string) => text.split("\n").filter((line) => line.startsWith(`- ${scope}-`)).length;
    expect(omitted).toBeGreaterThan(0);
    expect(omitted).toBeLessThan(6);
    for (const scope of ["project", "global", "cli"]) expect(shown(scope)).toBe(6);
    expect(shown("builtin")).toBe(6 - omitted);
  });

  it("refuses a project skill folder that is a link", async () => {
    const outside = skill("outside", "linked");
    fs.mkdirSync(at("project"));
    fs.symlinkSync(outside, at("project", "linked"), process.platform === "win32" ? "junction" : "dir");
    const skills = await list();
    expect(skills).toMatchObject([{ scope: "project", name: "linked", hash: "", files: [] }]);
    expect(skills[0]!.error).toMatch(/link/);
    expect(resolveCatalog(skills, open)).toEqual([]);
  });
});
