import { describe, expect, it } from "vitest";
import type { CliSkill, SkillSummary } from "@acp/shared";
import { folderName, groupSkills, keepLineEnds, markRead, readState, readVersions, skillFailure, toolNames, untrustedSkills, waitingCount } from "./skills";

const skill = (patch: Partial<SkillSummary>): SkillSummary => ({
  scope: "global", name: "notes", description: "", dir: "/data/skills/notes", hash: "h", enabled: true, trusted: true,
  cost: 0, hasScripts: false, files: ["SKILL.md"], error: null, ...patch
});
const cliSkill = (patch: Partial<CliSkill>): CliSkill => ({
  path: "/home/.claude/skills/pdf", realPath: "/home/.claude/skills/pdf", name: "pdf", description: "",
  nativeAdapters: ["claude-code"], choice: "pending", error: null, ...patch
});

describe("skills", () => {
  it("groups skills by where they live", () => {
    const kept = skill({ scope: "cli", name: "pdf", dir: "/home/.claude/skills/pdf" });
    const [project, all, builtin, found] = groupSkills(
      [skill({ scope: "builtin", name: "bug-fix" }), kept, skill({}), skill({ scope: "project", name: "house-style" })],
      [cliSkill({ choice: "keep" }), cliSkill({ realPath: "/home/other", name: "other" })]
    );
    expect([project, all, builtin, found].map((group) => group.title)).toEqual(["This project", "All projects", "Built in", "Found in your AI tools"]);
    expect([project, all, builtin].map((group) => group.rows.map((row) => row.skill.name))).toEqual([["house-style"], ["notes"], ["bug-fix"]]);
    // A kept skill is one row there, with the switch of its own entry in the list.
    expect(found.rows.map((row) => [row.cli.name, row.skill])).toEqual([["pdf", kept], ["other", null]]);
  });

  it("lets only the user's own skills be changed", () => {
    const rows = groupSkills([skill({ scope: "project" }), skill({}), skill({ scope: "builtin" })], []).slice(0, 3)
      .flatMap((group) => group.rows.map((row) => "editable" in row && row.editable));
    expect(rows).toEqual([true, true, false]);
    // The service refuses a name that is not a safe folder name.
    expect(groupSkills([skill({ name: "My Notes", error: "Bad name" })], [])[1].rows[0]!.editable).toBe(false);
  });

  it("names the folder of skills that share a name", () => {
    const folders = (list: SkillSummary[]) => groupSkills(list, []).slice(0, 2)
      .flatMap((group) => group.rows.map((row) => "folder" in row && row.folder));
    expect(folders([skill({}), skill({ dir: "C:\\data\\skills\\a-copy" }), skill({ name: "other" })])).toEqual(["notes", "a-copy", null]);
    // The same name in another place is another skill.
    expect(folders([skill({}), skill({ scope: "project" })])).toEqual([null, null]);
  });

  it("shows undecided CLI skills as waiting", () => {
    const list = [cliSkill({}), cliSkill({ choice: "keep" }), cliSkill({ choice: "ignore" }), cliSkill({ choice: "moved" })];
    expect(groupSkills([], list)[3].rows.map((row) => row.tags.map((tag) => tag.text))).toEqual([
      ["Waiting for your choice"], ["Kept where it is"], ["Ignored"], ["Moved to Quiver"]
    ]);
    expect(waitingCount(list)).toBe(1);
  });

  it("marks a skill with scripts", () => {
    const tags = (patch: Partial<SkillSummary>) => groupSkills([skill(patch)], [])[1].rows[0]!.tags.map((tag) => tag.text);
    expect(tags({ hasScripts: true })).toEqual(["Has scripts"]);
    expect(tags({})).toEqual([]);
    const kept = skill({ scope: "cli", dir: "/home/.claude/skills/pdf", hasScripts: true });
    expect(groupSkills([kept], [cliSkill({ choice: "keep" })])[3].rows[0]!.tags.map((tag) => tag.text)).toEqual(["Kept where it is", "Has scripts"]);
  });

  it("asks about project skills that are not allowed yet, except broken ones", () => {
    const fresh = skill({ scope: "project", trusted: false });
    expect(untrustedSkills([fresh, skill({ scope: "project" }), skill({ scope: "project", trusted: false, error: "Broken" })])).toEqual([fresh]);
    expect(groupSkills([fresh], [])[0].rows[0]!.tags.map((tag) => tag.text)).toEqual(["Not allowed yet"]);
  });

  it("allows only the version of a skill that the user has read", () => {
    const at = (hash: string, name = "house-style") => skill({ scope: "project", name, dir: `/repo/.quiver/skills/${name}`, trusted: false, hash });
    const listed = [at("v1"), at("w1", "other")];
    // Being in the list is not enough.
    expect(readVersions({}, listed)).toEqual([]);
    expect(listed.map((item) => readState({}, item))).toEqual(["unread", "unread"]);

    const seen = markRead({}, at("v1"), "v1");
    expect(readVersions(seen, listed)).toEqual([{ name: "house-style", hash: "v1" }]);
    expect(listed.map((item) => readState(seen, item))).toEqual(["read", "unread"]);

    // A reload brings another version, which has to be read again.
    const reloaded = [at("v2"), at("w1", "other")];
    expect(readState(seen, reloaded[0]!)).toBe("changed");
    expect(readVersions(seen, reloaded)).toEqual([]);
    expect(readVersions(markRead(seen, at("v2"), "v2"), reloaded)).toEqual([{ name: "house-style", hash: "v2" }]);
  });

  it("names the tools that have a skill", () => {
    expect(toolNames(["claude-code"])).toBe("Claude Code");
    expect(toolNames(["codex-cli", "antigravity-cli"])).toBe("Codex and Antigravity");
    expect(toolNames(["new-cli"])).toBe("new-cli");
  });

  it("shows what the service says without its status code", () => {
    expect(skillFailure("The name in SKILL.md must stay notes. (400)")).toBe("The name in SKILL.md must stay notes.");
    expect(skillFailure("Failed to fetch")).toBe("The background service did not answer. Restart the app. Running tasks are not affected.");
    expect(skillFailure("EPERM (500)")).toBe("Something went wrong: EPERM (500)");
  });

  it("keeps the Windows line ends that a text box drops", () => {
    expect(keepLineEnds("a\r\nb\r\n", "a\nc\n")).toBe("a\r\nc\r\n");
    expect(keepLineEnds("a\r\nb\r\n", "a\r\nc\n")).toBe("a\r\nc\r\n");
    expect(keepLineEnds("a\nb\n", "a\nc\n")).toBe("a\nc\n");
  });
});

it("keeps a backslash that is part of a folder name", () => {
  expect(folderName("/repo/.quiver/skills/team\\copy")).toBe("team\\copy");
  expect(folderName("C:\\repo\\.quiver\\skills\\copy")).toBe("copy");
});
