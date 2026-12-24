import fs from "node:fs";
import { parse } from "yaml";
import { SkillRegistrySchema, type SkillRegistry, type TaskProfileId } from "@acp/shared";

type Skill = SkillRegistry["skills"][number];

/** Read on every launch, so edits apply without a daemon restart. */
export function loadSkillRegistry(file: string): SkillRegistry {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return SkillRegistrySchema.parse({ version: 1, skills: [], mcpTools: {} });
  }
  try {
    return SkillRegistrySchema.parse(parse(raw) as unknown);
  } catch (err: unknown) {
    throw new Error(`Invalid skills file ${file}: ${(err as Error).message}`, { cause: err });
  }
}

export function selectSkills(registry: SkillRegistry, profile: TaskProfileId, prompt: string): Skill[] {
  const text = prompt.toLowerCase();
  const hits = (skill: Skill) => skill.keywords.filter((k) => text.includes(k.toLowerCase())).length;
  return registry.skills
    .filter((skill) => skill.profiles.includes(profile))
    .sort((a, b) => hits(b) - hits(a))
    .slice(0, registry.maxSkills);
}

export function selectMcpTools(registry: SkillRegistry, profile: TaskProfileId): string[] | null {
  return registry.mcpTools[profile] ?? null;
}
