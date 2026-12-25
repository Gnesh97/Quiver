import { SkillNameSchema } from "@acp/shared";
import type { CliSkill, SkillSummary } from "@acp/shared";
import { errorText } from "./copy";

export type CliChoice = "move" | "keep" | "ignore";

export const CLI_CHOICES: { value: CliChoice; label: string; description: string }[] = [
  { value: "move", label: "Move to Quiver", description: "All your AI tools can use it, and you can edit it here." },
  { value: "keep", label: "Keep where it is", description: "Quiver leaves the files alone and can offer it to other tools." },
  { value: "ignore", label: "Ignore", description: "Quiver does not use it. The tool that has it still does." }
];

export const COMMIT_NOTE = "Commit this file before you start a new task.";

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
}

export interface CliEntry {
  cli: CliSkill;
  /** The same skill as Quiver lists it, once the user keeps it where it is. */
  skill: SkillSummary | null;
  tags: SkillTag[];
}

type OwnGroup<Title extends string> = { title: Title; rows: SkillEntry[] };
export type SkillGroups = [
  OwnGroup<"This project">, OwnGroup<"All projects">, OwnGroup<"Built in">,
  { title: "Found in your AI tools"; rows: CliEntry[] }
];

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

/** Every group is there, also when it is empty. */
export function groupSkills(list: SkillSummary[], cli: CliSkill[]): SkillGroups {
  const own = (scope: SkillSummary["scope"]) => list.filter((skill) => skill.scope === scope).map((skill): SkillEntry => ({
    skill, tags: tagsOf(skill), editable: scope !== "builtin" && SkillNameSchema.safeParse(skill.name).success
  }));
  return [
    { title: "This project", rows: own("project") },
    { title: "All projects", rows: own("global") },
    { title: "Built in", rows: own("builtin") },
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
