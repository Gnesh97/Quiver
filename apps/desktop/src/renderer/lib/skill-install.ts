import type { SkillInstallRequest, SkillRef } from "@acp/shared";
import { skillScopeLabel } from "./copy";
import { COMMIT_NOTE } from "./skills";

export type InstallScope = "global" | "project";

/** What an approval in this window led to. */
export interface InstallResult extends SkillRef {
  scope: InstallScope;
  needsCommit: boolean;
}

export const SCRIPTS_NOTE = "Contains scripts. Quiver never runs them; an agent may if you let it.";
export const NOT_TEXT = "This file is not text, so it cannot be shown.";

export function scriptsNote(request: SkillInstallRequest): string | null {
  return request.hasScripts ? SCRIPTS_NOTE : null;
}

export interface ScopeChoice {
  value: InstallScope;
  label: string;
  description: string;
}

/** Where a skill can go. `workspaceId` is the project it was asked for in, which need not be the open one. */
export function scopeChoices(workspaceId: string | null, workspaces: { id: string; name: string }[], openId: string): ScopeChoice[] {
  const project = workspaces.find((entry) => entry.id === workspaceId);
  return [
    { value: "global", label: skillScopeLabel("global"), description: "Kept on this computer. Agents can use it everywhere." },
    ...(project ? [{
      value: "project" as const,
      label: project.id === openId ? skillScopeLabel("project") : `Only ${project.name}`,
      description: `Saved in ${project.name}, so that you can commit it.`
    }] : [])
  ];
}

export function installedText({ name, scope, needsCommit }: InstallResult): { title: string; next: string | null } {
  return { title: `${name} is installed for ${scope === "project" ? "one project" : "all projects"}.`, next: needsCommit ? COMMIT_NOTE : null };
}

/** A slow answer must not take a settled request back to waiting. */
export function upsertInstall(list: SkillInstallRequest[], request: SkillInstallRequest): SkillInstallRequest[] {
  const known = list.find((entry) => entry.id === request.id);
  if (!known) return [...list, request];
  if (known.status !== "pending" && request.status === "pending") return list;
  return list.map((entry) => entry.id === request.id ? request : entry);
}

/** Takes over the list of waiting requests. `asked` are the ids known when it was asked for: one of those that is not in it is settled. */
export function mergePending(list: SkillInstallRequest[], pending: SkillInstallRequest[], asked: string[]): SkillInstallRequest[] {
  const gone = (entry: SkillInstallRequest) =>
    entry.status === "pending" && asked.includes(entry.id) && !pending.some((request) => request.id === entry.id);
  return pending.reduce(upsertInstall, list.filter((entry) => !gone(entry)));
}

/** The requests that have something to show: what waits, and what was installed here until it is closed. */
export function openInstalls(list: SkillInstallRequest[], results: Record<string, InstallResult>): SkillInstallRequest[] {
  return list.filter((request) => request.status === "pending" || (request.status === "installed" && results[request.id]));
}

export type FileText = { text: string } | { notText: true } | { failure: string };

/** Whether every file was read, so that the user can know what an approval lets in. */
export function filesRead(files: { path: string }[], texts: Record<string, FileText>): "reading" | "failed" | "read" {
  const results = files.map(({ path }) => texts[path]);
  if (results.some((result) => result && "failure" in result)) return "failed";
  return results.every(Boolean) ? "read" : "reading";
}

/** Said beside the approval, because nobody can check these files here. */
export function unreadableNote(paths: string[]): string | null {
  if (paths.length === 0) return null;
  return `You cannot read ${new Intl.ListFormat("en").format(paths)} here, because ${paths.length === 1 ? "it is" : "they are"} not text.`;
}

export function existsText(name: string, scope: InstallScope): string {
  return `${scope === "project" ? "The project already has" : "You already have"} a skill named ${name}${scope === "project" ? "" : " for all projects"}. Replacing it deletes all its files.`;
}

/** The service only says that the name is taken. */
export function importFailure(problem: string): string {
  return /already exists\.$/.test(problem) ? `${problem} Delete that one first, or give this one another name.` : problem;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  return `${Math.round(bytes / 1024)} KB`;
}
