import { SkillNameSchema } from "@acp/shared";
import type { CliSkill, SkillSummary } from "@acp/shared";
import { errorText, skillScopeLabel } from "./copy";

export type CliChoice = "move" | "keep" | "ignore";

export const CLI_CHOICES: { value: CliChoice; label: string; description: string }[] = [
  { value: "move", label: "Move to Quiver", description: "All your AI tools can use it, and you can edit it here." },
  { value: "keep", label: "Keep where it is", description: "Quiver leaves the files alone and can offer it to other tools." },
  { value: "ignore", label: "Ignore", description: "Quiver does not use it. The tool that has it still does." }
];

export const COMMIT_NOTE = "Commit the skill's files before you start a new task.";

export interface SkillTag {
  text: string;
  /** It waits for the user. */
  attention?: boolean;
}

export interface SkillEntry {
  skill: SkillSummary;
  tags: SkillTag[];
  /** Whether the service lets the app change or delete it. */
  editable: boolean;
  /** The folder it is in, when another skill of the same place has its name too. */
  folder: string | null;
}

export interface CliEntry {
  cli: CliSkill;
  /** The same skill as Quiver lists it, once the user keeps it where it is. */
  skill: SkillSummary | null;
  tags: SkillTag[];
}

type OwnGroup = { title: string; rows: SkillEntry[] };
export type SkillGroups = [project: OwnGroup, global: OwnGroup, builtin: OwnGroup, found: { title: string; rows: CliEntry[] }];

const CHOICE_TAG: Record<CliSkill["choice"], SkillTag> = {
  pending: { text: "Waiting for your choice", attention: true },
  keep: { text: "Kept where it is" },
  ignore: { text: "Ignored" },
  moved: { text: "Moved to Quiver" }
};

const isUntrusted = (skill: SkillSummary) => skill.scope === "project" && !skill.trusted && skill.error === null;

function tagsOf(skill: SkillSummary): SkillTag[] {
  return [
    ...(isUntrusted(skill) ? [{ text: "Not allowed yet", attention: true }] : []),
    ...(skill.hasScripts ? [{ text: "Has scripts" }] : [])
  ];
}

/** The last part of a path, on Windows too. */
export const folderName = (dir: string): string => dir.split(/[\\/]/).pop()!;

/** Every group is there, also when it is empty. */
export function groupSkills(list: SkillSummary[], cli: CliSkill[]): SkillGroups {
  const own = (scope: SkillSummary["scope"]): OwnGroup => {
    const all = list.filter((skill) => skill.scope === scope);
    return {
      title: skillScopeLabel(scope),
      rows: all.map((skill) => ({
        skill, tags: tagsOf(skill), editable: scope !== "builtin" && SkillNameSchema.safeParse(skill.name).success,
        folder: all.some((other) => other !== skill && other.name === skill.name) ? folderName(skill.dir) : null
      }))
    };
  };
  return [
    own("project"),
    own("global"),
    own("builtin"),
    {
      title: "Found in your AI tools",
      rows: cli.map((entry) => {
        const skill = list.find((item) => item.scope === "cli" && item.dir === entry.realPath) ?? null;
        return { cli: entry, skill, tags: [CHOICE_TAG[entry.choice], ...(skill ? tagsOf(skill) : [])] };
      })
    }
  ];
}

export function waitingCount(cli: CliSkill[]): number {
  return cli.filter((skill) => skill.choice === "pending").length;
}

/** The project skills the user has to read before agents may use them. */
export function untrustedSkills(list: SkillSummary[]): SkillSummary[] {
  return list.filter(isUntrusted);
}

/** The version of each project skill that the user was shown, by its folder. */
export type SeenSkills = Record<string, string>;

/** Notes what is on the screen for the first time. A version that comes later was not shown yet, only listed. */
export function markShown(seen: SeenSkills, skills: SkillSummary[]): SeenSkills {
  const fresh = skills.filter((skill) => seen[skill.dir] === undefined);
  return fresh.length ? { ...seen, ...Object.fromEntries(fresh.map((skill) => [skill.dir, skill.hash])) } : seen;
}

export function markRead(seen: SeenSkills, skill: SkillSummary, hash: string): SeenSkills {
  return { ...seen, [skill.dir]: hash };
}

/** The skills that are no longer what the user was shown. */
export function changedSkills(seen: SeenSkills, skills: SkillSummary[]): SkillSummary[] {
  return skills.filter((skill) => seen[skill.dir] !== undefined && seen[skill.dir] !== skill.hash);
}

/** What an approval may name. The service allows a skill only while it still is that version. */
export function shownVersions(seen: SeenSkills, skills: SkillSummary[]): { name: string; hash: string }[] {
  return skills.flatMap(({ name, dir }) => seen[dir] === undefined ? [] : [{ name, hash: seen[dir] }]);
}

const TOOLS: Record<string, string> = { "claude-code": "Claude Code", "codex-cli": "Codex", "antigravity-cli": "Antigravity" };

export function toolNames(adapters: string[]): string {
  return new Intl.ListFormat("en").format(adapters.map((id) => TOOLS[id] ?? id));
}

/** The service words its refusals for the person, so only the status code goes. */
export function skillFailure(raw: string): string {
  const refusal = /^([\s\S]+) \((?:400|404|409)\)$/.exec(raw)?.[1];
  if (refusal) return refusal;
  const { title, action } = errorText(raw);
  return /failed to fetch/i.test(raw) ? `${title}. ${action}` : `${title}: ${raw}`;
}

/** A text box turns CRLF into LF; saving that would change every line of the file. */
export function keepLineEnds(original: string, edited: string): string {
  return original.includes("\r\n") ? edited.replace(/\r?\n/g, "\r\n") : edited;
}
