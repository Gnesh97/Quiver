import fs from "node:fs";
import { SKILL_BUDGET_LIMIT, skillBudget, type SkillSummary } from "@acp/shared";
import { describe, expect, it } from "vitest";
import { activeSkill, addSkill, chosenSkills, matchSkills, moveSkills, removeSkill, removeSkills, slashQuery, takeSlash, usableSkills } from "./skill-input";

const skill = (name: string, over: Partial<SkillSummary> = {}): SkillSummary => ({
  scope: "global", name, description: "", dir: name, hash: "h", enabled: true, trusted: true,
  cost: 10, hasScripts: false, files: [], error: null, ...over
});
const at = (text: string) => slashQuery(text, text.length);

describe("slashQuery", () => {
  it("opens only after a slash that starts a word", () => {
    expect(at("/")).toEqual({ query: "", start: 0 });
    expect(at("/rev")).toEqual({ query: "rev", start: 0 });
    expect(at("use /rev")).toEqual({ query: "rev", start: 4 });
    expect(at("first\n/rev")).toEqual({ query: "rev", start: 6 });
    expect(at("a/b")).toBeNull();
    expect(at("see https://x")).toBeNull();
    expect(at("//")).toBeNull();
    expect(at("/usr/bin")).toBeNull();
    expect(at("/rev ")).toBeNull();
    expect(at("")).toBeNull();
  });

  it("reads only up to the caret", () => {
    expect(slashQuery("/review now", 4)).toEqual({ query: "rev", start: 0 });
    expect(slashQuery("/review", 0)).toBeNull();
  });
});

describe("matchSkills", () => {
  const names = (list: SkillSummary[]) => list.map((s) => `${s.scope}:${s.name}`);

  it("puts name prefixes before other matches", () => {
    const list = [skill("code-review"), skill("notes", { description: "Review notes" }), skill("review"), skill("other")];
    expect(names(matchSkills(list, "REV"))).toEqual(["global:review", "global:code-review", "global:notes"]);
    expect(matchSkills(list, "")).toHaveLength(4);
  });

  it("leaves out disabled, untrusted and broken skills", () => {
    const list = [skill("a", { enabled: false }), skill("b", { trusted: false }), skill("c", { error: "bad" }), skill("d")];
    expect(names(matchSkills(list, ""))).toEqual(["global:d"]);
  });

  it("keeps the first scope for a repeated name", () => {
    const list = [skill("x", { scope: "builtin" }), skill("x", { scope: "cli" }), skill("x", { scope: "project" }), skill("x"),
      skill("y", { scope: "project", enabled: false }), skill("y", { scope: "cli" })];
    expect(names(matchSkills(list, ""))).toEqual(["project:x", "cli:y"]);
  });
});

describe("usableSkills", () => {
  const names = (list: SkillSummary[]) => list.map((s) => `${s.scope}:${s.name}`);

  it("leaves out disabled, untrusted and broken skills", () => {
    const list = [skill("a", { enabled: false }), skill("b", { trusted: false }), skill("c", { error: "bad" }), skill("d")];
    expect(names(usableSkills(list))).toEqual(["global:d"]);
  });

  it("keeps every usable scope for same-named skills in precedence order and deduplicates identical scope and name", () => {
    const list = [
      skill("review", { scope: "builtin" }),
      skill("review", { scope: "cli" }),
      skill("review", { scope: "global" }),
      skill("review", { scope: "project" }),
      skill("review", { scope: "global" }),
      skill("alpha", { scope: "global" }),
      skill("alpha", { scope: "project", enabled: false })
    ];
    expect(names(usableSkills(list))).toEqual([
      "global:alpha",
      "project:review",
      "global:review",
      "cli:review",
      "builtin:review"
    ]);
  });
});

describe("activeSkill", () => {
  const folder = new URL("../../../../../config/skills/", import.meta.url);
  const builtin = fs.readdirSync(folder).map((name) =>
    skill(name, { description: /^description: (.+)$/m.exec(fs.readFileSync(new URL(`${name}/SKILL.md`, folder), "utf8"))![1]! }));
  const active = (query: string, moved: number | null = null) => {
    const matches = matchSkills(builtin, query);
    return matches[activeSkill(matches, query, moved)]?.name ?? null;
  };

  it("takes no skill by itself that only has the word in its description", () => {
    // "Add pagination to /user" is a task about a path.
    expect(matchSkills(builtin, "user").map((s) => s.name)).toEqual(["bug-fix"]);
    expect(active("user")).toBeNull();
    expect(active("fix")).toBeNull();
  });

  it("takes the first one whose name starts with the word", () => {
    expect(active("")).toBe("bug-fix");
    expect(active("BUG")).toBe("bug-fix");
    expect(active("se")).toBe("security-pass");
  });

  it("takes the one the arrow keys went to", () => {
    expect(active("user", 0)).toBe("bug-fix");
    expect(active("", 1)).toBe("safe-refactor");
    // The list can get shorter meanwhile.
    expect(active("user", 3)).toBe("bug-fix");
    expect(activeSkill([], "zzz", 0)).toBe(-1);
  });
});

describe("chips", () => {
  const a = { scope: "global", name: "a" } as const;
  const b = { scope: "project", name: "b" } as const;

  it("keeps chips with their own draft", () => {
    let chips = addSkill({}, "chat:1", a);
    chips = addSkill(chips, "task:w", b);
    expect(chips).toEqual({ "chat:1": [a], "task:w": [b] });
    expect(removeSkill(chips, "chat:1", a)).toEqual({ "chat:1": [], "task:w": [b] });
  });

  it("holds one chip per name, the latest choice", () => {
    const mine = { scope: "project", name: "a" } as const;
    expect(addSkill(addSkill({}, "k", a), "k", mine).k).toEqual([mine]);
  });

  it("drops none when there are more than a run takes", () => {
    let chips = {};
    for (let i = 0; i < 11; i++) chips = addSkill(chips, "k", { scope: "global", name: `s${i}` });
    expect((chips as Record<string, unknown[]>).k).toHaveLength(11);
  });

  it("takes away only the chips that were sent", () => {
    expect(removeSkills({ k: [a, b], other: [a] }, "k", [a])).toEqual({ k: [b], other: [a] });
  });

  it("moves chips with a draft", () => {
    expect(moveSkills({ from: [a], to: [b] }, "from", "to")).toEqual({ from: [], to: [b, a] });
    const still = { to: [b] };
    expect(moveSkills(still, "from", "to")).toBe(still);
    expect(moveSkills(still, "to", "to")).toBe(still);
  });
});

describe("takeSlash", () => {
  it("removes the typed word and says where the caret goes", () => {
    expect(takeSlash("/rev", 0, 4)).toEqual({ text: "", caret: 0 });
    expect(takeSlash("use /rev", 4, 8)).toEqual({ text: "use ", caret: 4 });
  });

  it("removes the whole word when the caret is inside it", () => {
    expect(takeSlash("/review", 0, 4)).toEqual({ text: "", caret: 0 });
    expect(takeSlash("use /bug-fix now", 4, 7)).toEqual({ text: "use now", caret: 4 });
    expect(takeSlash("/değiştir\nb", 0, 3)).toEqual({ text: "\nb", caret: 0 });
    // What follows the word is the user's own text.
    expect(takeSlash("use /review, please", 4, 8)).toEqual({ text: "use , please", caret: 4 });
  });

  it("leaves one space between the words around it", () => {
    expect(takeSlash("use /rev now", 4, 8)).toEqual({ text: "use now", caret: 4 });
    expect(takeSlash("/rev now", 0, 4)).toEqual({ text: "now", caret: 0 });
    expect(takeSlash("a\n/rev\nb", 2, 6)).toEqual({ text: "a\n\nb", caret: 2 });
  });
});

describe("chosenSkills", () => {
  it("tells the skills that can be used from the ones that are gone", () => {
    const list = [skill("a"), skill("b", { enabled: false }), skill("c", { scope: "project" })];
    const refs = [{ scope: "global", name: "a" }, { scope: "global", name: "b" }, { scope: "global", name: "c" }] as const;
    expect(chosenSkills([...refs], list)).toEqual({ usable: [list[0]], gone: ["b", "c"] });
  });

  it("calls nothing gone before the list is read", () => {
    expect(chosenSkills([{ scope: "global", name: "a" }], null)).toEqual({ usable: [], gone: [] });
  });
});

describe("budget", () => {
  it("counts quotes twice like the CLI limit", () => {
    const plain = skillBudget({ profile: "quick_fix", task: "ab", skills: [] });
    expect(skillBudget({ profile: "quick_fix", task: '"\\', skills: [] }).used).toBe(plain.used + 2);
  });

  it("blocks sending over the limit", () => {
    const room = SKILL_BUDGET_LIMIT - skillBudget({ profile: "quick_fix", task: "", skills: [] }).used;
    expect(skillBudget({ profile: "quick_fix", task: "", skills: [skill("a", { cost: room })] }).over).toBe(false);
    expect(skillBudget({ profile: "quick_fix", task: "", skills: [skill("a", { cost: room + 1 })] }).over).toBe(true);
  });
});
