import type { SkillRef, SkillScope, SkillSummary } from "@acp/shared";

/** The `/word` being typed at the caret; a slash inside a path or a URL is not one. */
export function slashQuery(text: string, caret: number): { query: string; start: number } | null {
  const match = /(?<!\S)\/([^\s/]*)$/.exec(text.slice(0, caret));
  return match ? { query: match[1]!, start: match.index } : null;
}

/** The text without the `/word` that chose a skill, also the part of it after the caret, and where the caret goes. */
export function takeSlash(text: string, start: number, caret: number): { text: string; caret: number } {
  return { text: text.slice(0, start) + text.slice(caret).replace(/^[\p{L}\p{M}\p{N}_-]* ?/u, ""), caret: start };
}

const isUsable = (skill: SkillSummary): boolean => skill.enabled && skill.trusted && !skill.error;

const PRECEDENCE: SkillScope[] = ["project", "global", "cli", "builtin"];

/** What the slash menu offers: one usable skill per name, names that start with the query first. */
export function matchSkills(skills: SkillSummary[], query: string): SkillSummary[] {
  const usable = skills
    .filter(isUsable)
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

/** Every usable skill, one per scope and name, sorted by name then scope precedence. */
export function usableSkills(skills: SkillSummary[]): SkillSummary[] {
  const seen = new Set<string>();
  return skills
    .filter(isUsable)
    .sort((a, b) => a.name.localeCompare(b.name) || PRECEDENCE.indexOf(a.scope) - PRECEDENCE.indexOf(b.scope))
    .filter((skill) => {
      const key = `${skill.scope}:${skill.name}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/**
 * The match that Enter takes, or -1: then Enter is not for the menu. Only a name that starts with the query is taken
 * by itself, as the word may just be text. `moved` is where the arrow keys went.
 */
export function activeSkill(matches: SkillSummary[], query: string, moved: number | null): number {
  if (moved !== null) return Math.min(moved, matches.length - 1);
  return matches[0]?.name.startsWith(query.toLowerCase()) ? 0 : -1;
}

/** What the chosen skills are now; `gone` names the ones that were turned off, deleted or changed since. */
export function chosenSkills(refs: SkillRef[], skills: SkillSummary[] | null): { usable: SkillSummary[]; gone: string[] } {
  if (!skills) return { usable: [], gone: [] };
  const found = refs.map((ref) => skills.find((skill) => skill.scope === ref.scope && skill.name === ref.name && isUsable(skill)));
  return { usable: found.filter((skill) => skill !== undefined), gone: refs.filter((_, i) => !found[i]).map((ref) => ref.name) };
}

/** The chosen skills of each box, under the same keys as `Drafts`. */
export type SkillChips = Record<string, SkillRef[]>;

// More than a run takes is kept too: the composer says so, instead of a skill going missing unseen.
const merge = (first: SkillRef[], second: SkillRef[]): SkillRef[] =>
  [...first.filter((ref) => !second.some((other) => other.name === ref.name)), ...second];

export function addSkill(chips: SkillChips, key: string, { scope, name }: SkillRef): SkillChips {
  return { ...chips, [key]: merge(chips[key] ?? [], [{ scope, name }]) };
}

export function removeSkill(chips: SkillChips, key: string, ref: SkillRef): SkillChips {
  return { ...chips, [key]: (chips[key] ?? []).filter((other) => other.scope !== ref.scope || other.name !== ref.name) };
}

/** Takes away what was sent; a skill chosen meanwhile stays. */
export function removeSkills(chips: SkillChips, key: string, refs: SkillRef[] = []): SkillChips {
  return refs.reduce((rest, ref) => removeSkill(rest, key, ref), chips);
}

export function moveSkills(chips: SkillChips, from: string, to: string): SkillChips {
  const moving = chips[from] ?? [];
  if (from === to || moving.length === 0) return chips;
  return { ...chips, [from]: [], [to]: merge(chips[to] ?? [], moving) };
}
