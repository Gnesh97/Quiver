import type { SkillSummary } from "@acp/shared";
import type { CliEntry, SkillEntry, SkillGroups, SkillTag } from "./skills";

export type SkillFilter = "all" | "quiver" | "detected";

/** One thing in a row that can be acted on: a skill Quiver has, or a copy that only an AI tool has. */
export type SkillItem =
  | {
    kind: "quiver"; id: string; entry: SkillEntry;
    /** Moves that made this skill and can be undone. */
    moved: CliEntry[];
    /** Hidden kept copies with the same content. They are offered when this one is off, so its switch turns them too. */
    kept: SkillSummary[];
  }
  | {
    kind: "found"; id: string; entry: CliEntry;
    /** Other folders with the same content; keep and ignore go to them too. */
    copies: CliEntry[];
    /** The tools that have this content. */
    tools: string[];
    /** Quiver has other content under this name, so this one cannot be moved in. */
    moveBlocked: boolean;
  };

/** All skills of one name. */
export interface SkillGroup {
  key: string;
  name: string;
  description: string;
  /** "In Quiver" and the tools that have the skill. */
  sources: string[];
  /** How many different contents there are under this name. */
  versions: number;
  items: SkillItem[];
  inQuiver: boolean;
  detected: boolean;
}

const SOURCES: Record<string, string> = { "claude-code": "Claude", "codex-cli": "Codex", "antigravity-cli": "Antigravity" };
/** Which copy speaks for identical ones. */
const RANK = { keep: 0, pending: 1, ignore: 2, moved: 3 } as const;
const PLACE: Record<SkillSummary["scope"], string> = { project: "This project", global: "All projects", builtin: "Built in", cli: "Your AI tools" };

const toolsOf = (entries: CliEntry[]): string[] =>
  [...new Set(entries.flatMap(({ cli }) => cli.nativeAdapters).map((id) => SOURCES[id] ?? id))].sort();

/** What tells the contents apart; a skill that cannot be read is like no other. */
const contentOf = (hash: string | undefined, error: string | null, fallback: string) => (error === null && hash) || fallback;

function groupOf(key: string, own: SkillEntry[], found: CliEntry[]): SkillGroup {
  const present = found.filter(({ cli }) => cli.choice !== "moved");
  const moved = found.filter(({ cli }) => cli.choice === "moved");
  const global = own.find(({ skill }) => skill.scope === "global");
  // A project's skill is only there in that project, so it does not stand in for a tool's copy.
  const covered = new Set(own.filter(({ skill }) => skill.scope !== "project" && skill.error === null).map(({ skill }) => skill.hash));

  // The one that stands in front of each hidden copy: All projects before Built in.
  const cover = (hash: string) => global?.skill.hash === hash && global.skill.error === null
    ? global : own.find(({ skill }) => skill.scope === "builtin" && skill.error === null && skill.hash === hash);
  // The service has one switch for all kept copies of a name. Where another version is listed with it, that switch is
  // that row's to show, and turning a Quiver skill off must not take the other version away.
  const allKept = present.filter(({ cli }) => cli.choice === "keep");
  // A broken copy has no switch, so it cannot take over that one.
  const otherKept = allKept.some(({ cli, skill }) => cli.error === null && skill?.error === null && (!cli.hash || !cover(cli.hash)));
  const keptBehind = (entry: SkillEntry) => otherKept ? [] : allKept.flatMap(({ cli, skill }) =>
    skill && cover(cli.hash!) === entry ? [skill] : []);

  const same = new Map<string, CliEntry[]>();
  for (const entry of present) {
    const content = contentOf(entry.cli.hash, entry.cli.error, entry.cli.realPath);
    if (!covered.has(content)) same.set(content, [...(same.get(content) ?? []), entry]);
  }
  const items: SkillItem[] = [
    ...own.map((entry): SkillItem => {
      const kept = keptBehind(entry);
      const enabled = entry.skill.enabled || kept.some((skill) => skill.enabled);
      return { kind: "quiver", id: entry.skill.dir, entry: { ...entry, skill: { ...entry.skill, enabled } }, moved: entry === global ? moved : [], kept };
    }),
    ...[...same.values()].map((entries): SkillItem => {
      const [entry, ...copies] = [...entries].sort((a, b) => RANK[a.cli.choice] - RANK[b.cli.choice]);
      return { kind: "found", id: entry!.cli.realPath, entry: entry!, copies, tools: toolsOf(entries), moveBlocked: global !== undefined };
    }),
    // A move whose copy in Quiver is gone can still be undone.
    ...(global ? [] : moved).map((entry): SkillItem => ({ kind: "found", id: entry.cli.realPath, entry, copies: [], tools: [], moveBlocked: false }))
  ];
  const contents = new Set(items.map((item) => item.kind === "quiver"
    ? contentOf(item.entry.skill.hash, item.entry.skill.error, "")
    : contentOf(item.entry.cli.hash, item.entry.cli.error, "")));
  contents.delete("");
  const first = own[0]?.skill ?? found[0]!.cli;
  return {
    key,
    name: first.name,
    description: first.description,
    sources: [...(own.length ? ["In Quiver"] : []), ...toolsOf(present)],
    versions: contents.size,
    items,
    inQuiver: own.length > 0,
    detected: present.length > 0
  };
}

/** One row per name, in an order that a change of state does not move. */
export function mergeSkills([project, global, builtin, found]: SkillGroups): SkillGroup[] {
  const byName = new Map<string, { own: SkillEntry[]; found: CliEntry[] }>();
  const at = (name: string) => {
    const key = name.toLowerCase();
    const group = byName.get(key) ?? { own: [], found: [] };
    byName.set(key, group);
    return group;
  };
  for (const entry of [project, global, builtin].flatMap((group) => group.rows)) at(entry.skill.name).own.push(entry);
  for (const entry of found.rows) at(entry.cli.name).found.push(entry);
  return [...byName].sort(([a], [b]) => a.localeCompare(b, "en")).map(([key, group]) => groupOf(key, group.own, group.found));
}

export function filterSkills(groups: SkillGroup[], filter: SkillFilter): SkillGroup[] {
  return filter === "all" ? groups : groups.filter((group) => (filter === "quiver" ? group.inQuiver : group.detected));
}

export function searchSkills(groups: SkillGroup[], query: string): SkillGroup[] {
  const wanted = query.trim().toLowerCase();
  return wanted ? groups.filter((group) => [group.name, ...group.items.flatMap(descriptionsOf)]
    .some((text) => text.toLowerCase().includes(wanted))) : groups;
}

/** Every copy the row can show, not only the one that speaks for the group. */
function descriptionsOf(item: SkillItem): string[] {
  return item.kind === "quiver"
    ? [item.entry.skill, ...item.moved.map(({ cli }) => cli), ...item.kept].map(({ description }) => description)
    : [item.entry, ...item.copies].map(({ cli }) => cli.description);
}

const isWaiting = (item: SkillItem) => item.kind === "found" && item.entry.cli.choice === "pending";

export function waitingSkills(groups: SkillGroup[]): number {
  return groups.flatMap((group) => group.items).filter(isWaiting).length;
}

/** The tags of one item: where it is, then its state. */
export function itemTags(item: SkillItem): SkillTag[] {
  return item.kind === "quiver"
    ? [{ text: PLACE[item.entry.skill.scope] }, ...item.entry.tags]
    : [...item.tools.map((text) => ({ text })), ...item.entry.tags];
}

/** The tags of a row: all sources, then what needs a look. A row with one item carries that item's tags too. */
export function groupTags(group: SkillGroup): SkillTag[] {
  const sources = group.sources.map((text) => ({ text }));
  const [only, ...more] = group.items;
  const rest: SkillTag[] = only && !more.length ? itemTags(only) : [
    group.versions > 1 ? { text: `${group.versions} versions`, attention: true } : { text: `${group.items.length} copies` },
    ...(group.items.some(isWaiting) ? [{ text: "Waiting for your choice", attention: true }] : []),
    ...(group.items.some((item) => (item.kind === "quiver" ? item.entry.skill.error : item.entry.cli.error) !== null)
      ? [{ text: "Has a problem", attention: true }] : [])
  ];
  // "All projects" says no more than "In Quiver" for a single skill.
  const extra = rest.filter(({ text }) => !group.sources.includes(text) && !(text === "All projects" && !more.length));
  return [...sources, ...extra];
}
