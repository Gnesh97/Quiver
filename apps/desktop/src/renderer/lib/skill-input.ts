import type { SkillRef, SkillScope, SkillSummary } from "@acp/shared";

/** The `/word` being typed at the caret; a slash inside a path or a URL is not one. */
export function slashQuery(text: string, caret: number): { query: string; start: number } | null {
  const match = /(?<!\S)\/([^\s/]*)$/.exec(text.slice(0, caret));
  return match ? { query: match[1]!, start: match.index } : null;
}

const PRECEDENCE: SkillScope[] = ["project", "global", "cli", "builtin"];

/** What the slash menu offers: one usable skill per name, names that start with the query first. */
export function matchSkills(skills: SkillSummary[], query: string): SkillSummary[] {
  const usable = skills
    .filter((skill) => skill.enabled && skill.trusted && !skill.error)
    .sort((a, b) => PRECEDENCE.indexOf(a.scope) - PRECEDENCE.indexOf(b.scope));
  const byName = new Map<string, SkillSummary>();
  for (const skill of usable) if (!byName.has(skill.name)) byName.set(skill.name, skill);
  const wanted = query.toLowerCase();
  const rank = (skill: SkillSummary) =>
    skill.name.startsWith(wanted) ? 0 : `${skill.name}\n${skill.description}`.toLowerCase().includes(wanted) ? 1 : 2;
  return [...byName.values()]
    .filter((skill) => rank(skill) < 2)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** The chosen skills of each box, under the same keys as `Drafts`. */
export type SkillChips = Record<string, SkillRef[]>;

/** The most a run accepts. */
const MAX_CHIPS = 10;

const merge = (first: SkillRef[], second: SkillRef[]): SkillRef[] =>
  [...first.filter((ref) => !second.some((other) => other.name === ref.name)), ...second].slice(0, MAX_CHIPS);

export function addSkill(chips: SkillChips, key: string, { scope, name }: SkillRef): SkillChips {
  return { ...chips, [key]: merge(chips[key] ?? [], [{ scope, name }]) };
}

export function removeSkill(chips: SkillChips, key: string, ref: SkillRef): SkillChips {
  return { ...chips, [key]: (chips[key] ?? []).filter((other) => other.scope !== ref.scope || other.name !== ref.name) };
}

export function moveSkills(chips: SkillChips, from: string, to: string): SkillChips {
  const moving = chips[from] ?? [];
  if (from === to || moving.length === 0) return chips;
  return { ...chips, [from]: [], [to]: merge(chips[to] ?? [], moving) };
}
