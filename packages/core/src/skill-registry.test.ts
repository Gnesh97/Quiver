import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SkillRegistrySchema } from "@acp/shared";
import { loadSkillRegistry, selectMcpTools, selectSkills } from "./skill-registry.js";

const defaultFile = fileURLToPath(new URL("../../../config/skills.yaml", import.meta.url));

describe("skill registry", () => {
  it("picks at most maxSkills, best keyword match first", () => {
    const skill = (id: string, keywords: string[]) => ({ id, profiles: ["quick_fix"], keywords, instructions: id });
    const registry = SkillRegistrySchema.parse({ version: 1, mcpTools: {},
      skills: [skill("a", []), skill("b", ["css"]), skill("c", ["css", "button"]), skill("d", []), skill("e", [])] });
    expect(selectSkills(registry, "quick_fix", "fix button css").map((s) => s.id)).toEqual(["c", "b", "a"]);
    expect(selectSkills(registry, "deep_debug", "css")).toEqual([]);
  });

  it("treats a missing file as empty, throws on an invalid one, and rereads on every load", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-skills-"));
    const file = path.join(dir, "skills.yaml");
    try {
      expect(loadSkillRegistry(file).skills).toEqual([]);
      expect(selectMcpTools(loadSkillRegistry(file), "cross_review")).toBeNull();
      fs.writeFileSync(file, "version: 1\nskills: []\nmcpTools:\n  cross_review: [memory_search]\n");
      expect(selectMcpTools(loadSkillRegistry(file), "cross_review")).toEqual(["memory_search"]);
      expect(selectMcpTools(loadSkillRegistry(file), "quick_fix")).toBeNull();
      fs.writeFileSync(file, "version: 2\n");
      expect(() => loadSkillRegistry(file)).toThrow(file);
      fs.writeFileSync(file, "version: [\n");
      expect(() => loadSkillRegistry(file)).toThrow(file);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ships one default skill per profile and a read-only cross_review tool list", () => {
    const registry = loadSkillRegistry(defaultFile);
    for (const profile of ["quick_fix", "spec_feature", "deep_debug", "cross_review"] as const) {
      expect(selectSkills(registry, profile, "")).toHaveLength(1);
    }
    expect(selectMcpTools(registry, "cross_review")).toEqual(["memory_search"]);
  });
});
