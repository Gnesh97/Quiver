import fs from "node:fs";
import path from "node:path";
import { promptCost, skillKey, type CliSkill, type SkillScope, type SkillSummary } from "@acp/shared";
import { scrubSecretsAndPii } from "./context-compiler.js";
import { readSkillDir } from "./skill-package.js";

/** Which skills a launch is offered, and the text that offers them. */

const MAX_CATALOG = 4000;
const MAX_LINE_DESCRIPTION = 120;
const PRIORITY: Record<SkillScope, number> = { project: 0, global: 1, cli: 2, builtin: 3 };

/** A skill folder found in a CLI's own directories; `roots` are all the CLI directories it shows up in. */
export interface CliSkillSource {
  dir: string;
  roots: string[];
  choice: CliSkill["choice"];
}

/** A listed skill; the last two are set for `cli` skills only. */
export type ListedSkill = SkillSummary & { choice?: CliSkill["choice"]; roots?: string[] };

const scrub = (text: string): string => scrubSecretsAndPii(text).text;

/**
 * `enabled` and `trusted` are placeholders here: the switches and approvals are applied by
 * `resolveCatalog`. A project skill starts untrusted.
 */
async function readSummary(scope: SkillScope, dir: string): Promise<ListedSkill> {
  const base = { scope, dir, enabled: true, trusted: scope !== "project" };
  try {
    const { name, description, body, files, hasScripts, hash } = await readSkillDir(dir);
    const paths = files.map((file) => file.path);
    const cost = promptCost(selectedBlock([{ name, body, dir, files: paths }]));
    return { ...base, name, description: scrub(description), hash, cost, hasScripts, files: paths, error: null };
  } catch (err: unknown) {
    const error = scrub(err instanceof Error ? err.message : String(err));
    return { ...base, name: path.basename(dir), description: "", hash: "", cost: 0, hasScripts: false, files: [], error };
  }
}

/** The skill folders under `root`. A root that is missing or unreadable holds none. */
async function skillDirs(root: string): Promise<string[]> {
  const names = await fs.promises.readdir(root).catch(() => []);
  const dirs: string[] = [];
  for (const name of names.sort()) {
    if (name.startsWith(".")) continue;
    const dir = path.join(root, name);
    // A dangling link has no stat; it stays, so that it is listed with its error.
    const stat = await fs.promises.stat(dir).catch(() => null);
    if (!stat || stat.isDirectory()) dirs.push(dir);
  }
  return dirs;
}

export async function listSkills(roots: {
  builtin: string;
  global: string;
  project: string | null;
  cli: CliSkillSource[];
}): Promise<SkillSummary[]> {
  const skills: ListedSkill[] = [];
  for (const scope of ["project", "global", "builtin"] as const) {
    const root = roots[scope];
    if (root === null) continue;
    for (const dir of await skillDirs(root)) skills.push(await readSummary(scope, dir));
  }
  for (const source of roots.cli) {
    skills.push({ ...(await readSummary("cli", source.dir)), choice: source.choice, roots: source.roots });
  }
  return skills.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : PRIORITY[a.scope] - PRIORITY[b.scope]));
}

function folderKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** The skills one launch is offered, one per name. `nativeRoots` are the folders its CLI reads by itself. */
export function resolveCatalog(
  skills: SkillSummary[],
  rules: { disabled: Set<string>; trusted(name: string, hash: string): boolean; nativeRoots: string[] }
): SkillSummary[] {
  const native = new Set(rules.nativeRoots.map(folderKey));
  const chosen = new Map<string, SkillSummary>();
  for (const skill of skills as ListedSkill[]) {
    if (skill.error !== null || rules.disabled.has(skillKey(skill))) continue;
    if (skill.scope === "project" && !rules.trusted(skill.name, skill.hash)) continue;
    if (skill.scope === "cli" && (skill.choice !== "keep" || skill.roots?.some((root) => native.has(folderKey(root))))) continue;
    const other = chosen.get(skill.name);
    if (!other || PRIORITY[skill.scope] < PRIORITY[other.scope]) chosen.set(skill.name, { ...skill, enabled: true, trusted: true });
  }
  return [...chosen.values()];
}

/** One line, so that a description cannot start a heading or a list item of its own. */
function shortDescription(description: string): string {
  // Scrubbed before the cut: half a secret would no longer be recognised.
  const chars = Array.from(scrub(description).replace(/\s+/g, " ").trim());
  return chars.length > MAX_LINE_DESCRIPTION ? `${chars.slice(0, MAX_LINE_DESCRIPTION - 1).join("")}…` : chars.join("");
}

export function catalogBlock(
  entries: { name: string; description: string; hash: string }[],
  snapshotRoot: string
): { text: string; omitted: number } {
  if (!entries.length) return { text: "", omitted: 0 };
  const header = [
    "# Available skills",
    `Read a skill before you do work it describes: call get_skill("<name>"). If that tool is missing or fails, read ${snapshotRoot}/<folder>/SKILL.md (read only).`
  ];
  const lines = entries.map((entry) => `- ${entry.name}: ${shortDescription(entry.description)} [${entry.hash}]`);
  const render = (shown: number): string => {
    const missing = lines.length - shown;
    return [...header, ...lines.slice(0, shown), ...(missing ? [`(${missing} more skills are not listed.)`] : [])].join("\n");
  };
  let shown = lines.length;
  while (shown > 0 && render(shown).length > MAX_CATALOG) shown--;
  return { text: render(shown), omitted: lines.length - shown };
}

/** The full text of the skills the user chose. `files` are paths inside `dir`, with `/`. */
export function selectedBlock(skills: { name: string; body: string; dir: string; files: string[] }[]): string {
  if (!skills.length) return "";
  const blocks = skills.map(({ name, body, dir, files }) => {
    const extra = files.filter((file) => file !== "SKILL.md");
    const hint = extra.length
      ? [
          "",
          "Files in this skill:",
          ...extra.map((file) => `- ${file}`),
          `Read one with get_skill_file("${name}", "<path>"), or read ${dir}/<path> (read only).`
        ]
      : [];
    // Only the skill's own words are scrubbed: a masked file or folder path could not be read.
    return [`## ${name}`, scrub(body), ...hint].join("\n");
  });
  return ["# Selected skills\nThe user chose these skills for this task. Follow them.", ...blocks].join("\n\n");
}
