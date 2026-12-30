import { describe, expect, it } from "vitest";
import type { CliSkill, SkillSummary } from "@acp/shared";
import { groupSkills } from "./skills";
import { filterSkills, groupTags, mergeSkills, searchSkills, waitingSkills } from "./skills-view";

const skill = (patch: Partial<SkillSummary>): SkillSummary => ({
  scope: "global", name: "pdf", description: "", dir: "/data/skills/pdf", hash: "a", enabled: true, trusted: true,
  cost: 0, hasScripts: false, files: ["SKILL.md"], error: null, ...patch
});
const found = (tool: "claude" | "codex", patch: Partial<CliSkill> = {}): CliSkill => ({
  path: `/home/.${tool}/skills/pdf`, realPath: `/home/.${tool}/skills/pdf`, name: "pdf", description: "",
  nativeAdapters: [tool === "claude" ? "claude-code" : "codex-cli"], choice: "pending", error: null, hash: "a", ...patch
});
const merge = (skills: SkillSummary[], cli: CliSkill[]) => mergeSkills(groupSkills(skills, cli));
const tags = (skills: SkillSummary[], cli: CliSkill[]) => groupTags(merge(skills, cli)[0]!).map((tag) => tag.text);

describe("skills view", () => {
  it("shows identical copies of two tools as one row with both sources", () => {
    const [group, ...rest] = merge([], [found("claude"), found("codex", { name: "PDF" })]);
    expect(rest).toEqual([]);
    expect(group!.sources).toEqual(["Claude", "Codex"]);
    expect(group!.versions).toBe(1);
    expect(group!.items).toHaveLength(1);
    expect(group!.items[0]).toMatchObject({ kind: "found", tools: ["Claude", "Codex"], copies: [{ cli: { realPath: "/home/.codex/skills/pdf" } }] });
    expect(waitingSkills([group!])).toBe(1);
  });

  it("offers nothing more for copies of a skill that Quiver already has", () => {
    const [group, ...rest] = merge([skill({})], [found("claude"), found("codex")]);
    expect(rest).toEqual([]);
    expect(group!.items.map((item) => item.kind)).toEqual(["quiver"]);
    expect(group!.sources).toEqual(["In Quiver", "Claude", "Codex"]);
    expect(waitingSkills([group!])).toBe(0);
  });

  it("keeps a tool's copy that only a project's skill matches", () => {
    expect(merge([skill({ scope: "project" })], [found("claude")])[0]!.items.map((item) => item.kind)).toEqual(["quiver", "found"]);
  });

  it("flags different contents and keeps every one of them", () => {
    const [group] = merge([], [found("claude"), found("codex", { hash: "b" })]);
    expect(group!.versions).toBe(2);
    expect(group!.items.map((item) => item.id)).toEqual(["/home/.claude/skills/pdf", "/home/.codex/skills/pdf"]);
    expect(tags([], [found("claude"), found("codex", { hash: "b" })])).toEqual(["Claude", "Codex", "2 versions", "Waiting for your choice"]);
  });

  it("does not move in other content over a skill that Quiver has", () => {
    const [group] = merge([skill({})], [found("codex", { hash: "b" })]);
    expect(group!.versions).toBe(2);
    expect(group!.items[1]).toMatchObject({ kind: "found", moveBlocked: true });
  });

  it("does not take skills that cannot be read, or without a hash, as identical", () => {
    const broken = { error: "Bad", hash: undefined };
    expect(merge([], [found("claude", broken), found("codex", broken)])[0]!.items).toHaveLength(2);
  });

  it("lets a decided copy speak for identical ones", () => {
    const [group] = merge([], [found("claude"), found("codex", { choice: "keep" })]);
    expect(group!.items[0]).toMatchObject({ entry: { cli: { choice: "keep" } } });
    expect(waitingSkills([group!])).toBe(0);
  });

  it("puts the way back on the Quiver row after a move", () => {
    const [group] = merge([skill({ hash: "edited" })], [found("claude", { choice: "moved" })]);
    expect(group!.items).toMatchObject([{ kind: "quiver", moved: [{ cli: { choice: "moved" } }] }]);
    expect(group!.versions).toBe(1);
    expect(group!.sources).toEqual(["In Quiver"]);
    // Without the copy in Quiver, the move has a row of its own.
    expect(merge([], [found("claude", { choice: "moved" })])[0]!.items.map((item) => item.kind)).toEqual(["found"]);
  });

  it("keeps the order when a skill moves to Quiver", () => {
    const other = (name: string) => found("claude", { name, realPath: `/home/${name}`, hash: name });
    const names = (skills: SkillSummary[], cli: CliSkill[]) => merge(skills, cli).map((group) => group.key);
    expect(names([], [other("alpha"), found("claude"), other("zeta")])).toEqual(["alpha", "pdf", "zeta"]);
    // The service lists a moved skill last.
    expect(names([skill({})], [other("alpha"), other("zeta"), found("claude", { choice: "moved" })])).toEqual(["alpha", "pdf", "zeta"]);
  });

  it("filters by where a skill is", () => {
    const groups = merge(
      [skill({ name: "mine", dir: "/data/mine" })],
      [found("claude"), found("claude", { name: "gone", realPath: "/home/gone", choice: "moved" })]
    );
    const keys = (filter: "all" | "quiver" | "detected") => filterSkills(groups, filter).map((group) => group.key);
    expect(keys("all")).toEqual(["gone", "mine", "pdf"]);
    expect(keys("quiver")).toEqual(["mine"]);
    expect(keys("detected")).toEqual(["pdf"]);
  });
});

describe("a kept copy behind a Quiver row", () => {
  const kept = skill({ scope: "cli", dir: "/home/.claude/skills/pdf" });

  it("is switched by that row, which is on while the copy is still offered", () => {
    const [group] = merge([skill({ enabled: false }), kept], [found("claude", { choice: "keep" })]);
    expect(group!.items).toMatchObject([{ kind: "quiver", kept: [{ scope: "cli" }], entry: { skill: { scope: "global", enabled: true } } }]);
    const [off] = merge([skill({ enabled: false }), { ...kept, enabled: false }], [found("claude", { choice: "keep" })]);
    expect(off!.items).toMatchObject([{ entry: { skill: { enabled: false } } }]);
  });

  it("stays with the Quiver row when the other kept copy is broken and has no switch", () => {
    const broken = skill({ scope: "cli", dir: "/home/.codex/skills/pdf", hash: "", error: "Bad" });
    const [group] = merge([skill({}), kept, broken], [found("claude", { choice: "keep" }), found("codex", { choice: "keep", hash: undefined, error: "Bad" })]);
    expect(group!.items[0]).toMatchObject({ kind: "quiver", kept: [{ dir: "/home/.claude/skills/pdf" }] });
  });

  it("is left alone when another kept version has its own switch for the name", () => {
    const other = skill({ scope: "cli", dir: "/home/.codex/skills/pdf", hash: "b" });
    const [group] = merge([skill({ enabled: false }), kept, other], [found("claude", { choice: "keep" }), found("codex", { choice: "keep", hash: "b" })]);
    expect(group!.items).toMatchObject([{ kind: "quiver", kept: [], entry: { skill: { enabled: false } } }, { kind: "found" }]);
  });
});

describe("searchSkills", () => {
  const groups = merge([skill({ name: "pdf", description: "Read documents" }), skill({ name: "test-first", dir: "/data/skills/test-first", description: "Write the test before the code" })], []);
  const names = (query: string) => searchSkills(groups, query).map((group) => group.name);

  it("matches the name or the description, ignoring case and outer spaces", () => {
    expect(names("  PDF ")).toEqual(["pdf"]);
    expect(names("before the CODE")).toEqual(["test-first"]);
    expect(names("")).toEqual(["pdf", "test-first"]);
    expect(names("nothing")).toEqual([]);
  });
});

describe("searchSkills with several copies of one name", () => {
  it("also matches the description of a later copy", () => {
    const groups = merge([skill({ description: "Read documents" })], [found("codex", { description: "Fill in forms", hash: "b" })]);
    expect(searchSkills(groups, "forms").map((group) => group.name)).toEqual(["pdf"]);
  });
});

describe("searchSkills after a move into Quiver", () => {
  it("does not match the old description kept for undo", () => {
    const groups = merge([skill({ description: "Read documents" })], [found("codex", { description: "Fill in forms", choice: "moved" })]);
    expect(searchSkills(groups, "forms")).toEqual([]);
  });
});
