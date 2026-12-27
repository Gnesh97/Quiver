import fs from "node:fs";
import path from "node:path";
import { promptCost, SKILL_BUDGET_LIMIT, skillKey, type CliSkill, type SkillScope, type SkillSummary } from "@acp/shared";
import { hasSecret, scrubSecretsAndPii } from "./context-compiler.js";
import { hiddenInSkill } from "./hidden-text.js";
import { loadSkillDir } from "./skill-package.js";

/** Which skills a launch is offered, and the text that offers them. */

const MAX_CATALOG = 4000;
const MAX_LINE_DESCRIPTION = 120;
const MAX_LISTED_FILES = 30;
/** At least as long as the daemon's `<dataDir>/skill-snapshots/<hash>`, so that a cost is never too low. */
const WORST_DIR = "x".repeat(300);
const PRIORITY: Record<SkillScope, number> = { project: 0, global: 1, cli: 2, builtin: 3 };

/** Sorts what matters most first, where not every skill has room. */
export const bySkillScope = (a: { scope: SkillScope }, b: { scope: SkillScope }): number => PRIORITY[a.scope] - PRIORITY[b.scope];

/** What a chosen skill takes of a prompt. */
export const skillCost = (name: string, body: string, files: string[]): number =>
  promptCost(selectedBlock([{ name, body, dir: WORST_DIR, files }]));

/** A skill folder found in a CLI's own directories; `roots` are all the CLI directories it shows up in. */
export interface CliSkillSource {
  dir: string;
  roots: string[];
  choice: CliSkill["choice"];
}

/** A listed skill; the last two are set for `cli` skills only. */
export type ListedSkill = SkillSummary & { choice?: CliSkill["choice"]; roots?: string[] };

/** For a prompt: C0 controls go first, as one inside a secret would hide it from the scrub. */
const scrub = (text: string): string => scrubSecretsAndPii(text.replace(/[\u0000-\u0008\u000b-\u001f]/g, "")).text;

const baseOf = (scope: SkillScope, dir: string) => ({ scope, dir, enabled: true, trusted: scope !== "project" });

function failed(scope: SkillScope, dir: string, message: string): ListedSkill {
  const rest = { description: "", hash: "", cost: 0, hasScripts: false, files: [] };
  return { ...baseOf(scope, dir), ...rest, name: path.basename(dir), error: scrub(message) };
}

/**
 * `enabled` and `trusted` are placeholders here: the switches and approvals are applied by
 * `resolveCatalog`. A project skill starts untrusted.
 */
async function readSummary(scope: SkillScope, dir: string): Promise<ListedSkill> {
  try {
    const { pkg, contents } = await loadSkillDir(dir);
    const { name, description, body, files, hasScripts, hash } = pkg;
    // It comes with the repository, so what cannot be seen may be meant to go unseen.
    const hidden = scope === "project" ? hiddenInSkill(description, contents) : null;
    if (hidden) return failed(scope, dir, `${hidden} Remove it to use this skill.`);
    const paths = files.map((file) => file.path);
    const cost = skillCost(name, body, paths);
    return { ...baseOf(scope, dir), name, description: scrub(description), hash, cost, hasScripts, files: paths, error: null };
  } catch (err: unknown) {
    return failed(scope, dir, err instanceof Error ? err.message : String(err));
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
    for (const dir of await skillDirs(root)) {
      // A repository can commit a link, which must not offer what is outside of it.
      const linked = scope === "project" && (await fs.promises.lstat(dir).catch(() => null))?.isSymbolicLink();
      skills.push(linked
        ? failed(scope, dir, "A project skill folder cannot be a link. Replace it with a folder.")
        : await readSummary(scope, dir));
    }
  }
  for (const source of roots.cli) {
    skills.push({ ...(await readSummary("cli", source.dir)), choice: source.choice, roots: source.roots });
  }
  // Of two folders with one name, the one that is called so comes first: it is the one that is edited and removed.
  const other = (skill: ListedSkill) => Number(path.basename(skill.dir) !== skill.name);
  return skills.sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : PRIORITY[a.scope] - PRIORITY[b.scope] || other(a) - other(b));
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
  const isNative = (skill: ListedSkill) => skill.scope === "cli" && !!skill.roots?.some((root) => native.has(folderKey(root)));
  const chosen = new Map<string, ListedSkill>();
  for (const skill of skills as ListedSkill[]) {
    if (skill.error !== null || rules.disabled.has(skillKey(skill))) continue;
    if (skill.scope === "project" && !rules.trusted(skill.name, skill.hash)) continue;
    if (skill.scope === "cli" && skill.choice !== "keep") continue;
    const other = chosen.get(skill.name);
    const rank = other ? PRIORITY[skill.scope] - PRIORITY[other.scope] : -1;
    if (rank < 0 || (rank === 0 && isNative(skill))) chosen.set(skill.name, { ...skill, enabled: true, trusted: true });
  }
  // The CLI loads its own skill by itself, and a builtin of that name must not be offered beside it.
  return [...chosen.values()].filter((skill) => !isNative(skill));
}

/** One line, so that a description cannot start a heading or a list item of its own. */
function shortDescription(description: string): string {
  // Scrubbed before the cut: half a secret would no longer be recognised.
  const chars = Array.from(scrub(description).replace(/\s+/g, " ").trim());
  return chars.length > MAX_LINE_DESCRIPTION ? `${chars.slice(0, MAX_LINE_DESCRIPTION - 1).join("")}…` : chars.join("");
}

export function catalogBlock(
  entries: { scope?: SkillScope; name: string; description: string; hash: string }[],
  snapshotRoot: string
): { text: string; omitted: number } {
  if (!entries.length) return { text: "", omitted: 0 };
  const header = [
    "# Available skills",
    `Read a skill before you do work it describes: call get_skill("<name>"). If that tool is missing or fails, read ${snapshotRoot}/<folder>/SKILL.md (read only).`
  ];
  const lines = entries.map((entry) => `- ${entry.name}: ${shortDescription(entry.description)} [${entry.hash}]`);
  const rank = (index: number) => PRIORITY[entries[index]!.scope ?? "builtin"];
  // What stays when there is no room for all; the lines keep their own order.
  const kept = lines.map((_, index) => index).sort((a, b) => rank(a) - rank(b));
  const render = (shown: number): string => {
    const missing = lines.length - shown;
    const keep = new Set(kept.slice(0, shown));
    return [...header, ...lines.filter((_, index) => keep.has(index)), ...(missing ? [`(${missing} more skills are not listed.)`] : [])].join("\n");
  };
  let shown = lines.length;
  while (shown > 0 && render(shown).length > MAX_CATALOG) shown--;
  return { text: render(shown), omitted: lines.length - shown };
}

const SELECTED_HEADER = "# Selected skills\nThe user chose these skills for this task. Follow them.";

/** The full text of the skills the user chose. `files` are paths inside `dir`, with `/`. */
export function selectedBlock(skills: { name: string; body: string; dir: string; files: string[] }[]): string {
  if (!skills.length) return "";
  const blocks = skills.map(({ name, body, dir, files }) => {
    const extra = files.filter((file) => file !== "SKILL.md" && !hasSecret(file));
    const render = (instructions: string, at: string): string => [
      `## ${name}`,
      instructions,
      ...(extra.length
        ? [
            "",
            "Files in this skill:",
            ...extra.slice(0, MAX_LISTED_FILES).map((file) => `- ${file}`),
            ...(extra.length > MAX_LISTED_FILES ? [`(${extra.length - MAX_LISTED_FILES} more; get_skill("${name}") lists them all.)`] : []),
            `Read one with get_skill_file("${name}", "<path>"), or read ${at}/<path> (read only).`
          ]
        : [])
    ].join("\n");
    // Only the skill's own words are scrubbed: a masked file or folder path could not be read.
    const text = scrub(body);
    // Instructions that could never be sent, even alone, are read by the agent itself. Measured with the
    // longest folder, as `skillCost` is, so that the cost and the prompt agree.
    if (promptCost(`${SELECTED_HEADER}\n\n${render(text, WORST_DIR)}`) <= SKILL_BUDGET_LIMIT) return render(text, dir);
    return render(`These instructions are too long to put here. Read all of them before you start: call get_skill("${name}"). If that tool is missing or fails, read ${dir}/SKILL.md (read only).`, dir);
  });
  return [SELECTED_HEADER, ...blocks].join("\n\n");
}
