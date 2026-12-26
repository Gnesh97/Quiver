import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseSkillMd, readSkillDir } from "./skill-package.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const skillsDir = path.join(repoRoot, "config", "skills");
const NAMES = ["bug-fix", "safe-refactor", "security-pass", "test-first"];

describe("built-in skills", () => {
  it("ships four valid built-in skills of 250 to 400 words", async () => {
    expect(fs.readdirSync(skillsDir).sort()).toEqual(NAMES);
    for (const name of NAMES) {
      const dir = path.join(skillsDir, name);
      const skill = await readSkillDir(dir);
      expect(skill.name).toBe(name);
      expect(skill.description.length).toBeLessThanOrEqual(120);
      expect(skill.hasScripts).toBe(false);
      const { body } = parseSkillMd(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8"));
      const words = body.split(/\s+/).filter(Boolean).length;
      expect(words, name).toBeGreaterThanOrEqual(250);
      expect(words, name).toBeLessThanOrEqual(400);
    }
  });

  it("the built-ins are inside the packaged defaults folder", () => {
    const builder = parse(fs.readFileSync(path.join(repoRoot, "electron-builder.yml"), "utf8")) as {
      extraResources: { from: string; to: string; filter?: string[] }[];
    };
    expect(builder.extraResources).toContainEqual({ from: "config", to: "sidecar/config" });
  });
});
