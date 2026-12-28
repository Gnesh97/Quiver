// Turning a task's work into commits that may leave its worktree: shared by the merge queue and by publishing.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AcpProjectConfig, Task, Workspace } from "@acp/shared";
import { bootstrappedPaths, cleanPublicText, effectiveDenyPaths, loadAcpConfig, matchDenyPath, type WorktreeManager } from "@acp/core";
import { verificationCommandsApproved } from "./run-orchestrator.js";

const MAX_LISTED_FILES = 20;

export interface PathRules {
  /** Must never reach main: denied, or put into the worktree by the bootstrap. */
  blocked: (rel: string) => boolean;
  bootstrapped: (rel: string) => boolean;
  /** Rendered anew for every task, so it always differs. */
  isEnvTarget: (rel: string) => boolean;
}

export function pathRules(config: AcpProjectConfig, worktreePath?: string): PathRules {
  const denyPaths = effectiveDenyPaths(config);
  const normalize = (rel: string) => path.posix.normalize(rel.replace(/\\/g, "/")).replace(/\/$/, "").toLowerCase();
  const { link, copy } = config.bootstrap;
  const envTarget = config.env.template ? normalize(config.env.target) : null;
  const targets = [...link, ...copy, ...(envTarget ? [envTarget] : []), ...(worktreePath ? bootstrappedPaths(worktreePath) : [])].map(normalize);
  const bootstrapped = (rel: string) => targets.some((target) => `${normalize(rel)}/`.startsWith(`${target}/`));
  return {
    blocked: (rel) => matchDenyPath(rel, denyPaths) || bootstrapped(rel),
    bootstrapped,
    isEnvTarget: (rel) => normalize(rel) === envTarget
  };
}

/** Names what checks passed on: the files of a commit and everything .acp.yaml says about setting up and testing them. */
export function checkStamp(treeSha: string, config: AcpProjectConfig): string {
  return crypto.createHash("sha256").update(`${treeSha}\n${JSON.stringify(config)}`).digest("hex");
}

function sameFile(a: string, b: string): boolean {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

export function listFiles(files: string[]): string {
  const more = files.length - MAX_LISTED_FILES;
  return files.slice(0, MAX_LISTED_FILES).join("\n") + (more > 0 ? `\nand ${more} more` : "");
}

export function commitMessage(task: Task, roots: string[] = [os.homedir()]): string {
  // The commit may be published, so its subject holds no secrets and no paths of this machine.
  const subject = cleanPublicText(task.prompt, roots).trim().split(/\r?\n/)[0]!.slice(0, 72);
  return `acp: ${subject}\n\nTask: ${task.id}`;
}

/** Hooks and git explain themselves on stdout or stderr; the error message only carries stderr. */
export function describeError(err: unknown): string {
  const { message, stdout } = err as { message?: string; stdout?: string };
  return [message ?? String(err), stdout].filter(Boolean).join("\n");
}

/** A failure outside the task's content: approving its inbox item retries the merge without starting an agent. */
export function retryError(message: string): Error {
  return Object.assign(new Error(message), { retry: true });
}

/** A hook, a timeout or a missing identity is not for an agent to fix; conflict markers and nested repositories are. */
export async function gitStep<T>(worktreePath: string, step: Promise<T>): Promise<T> {
  try {
    return await step;
  } catch (err: unknown) {
    if ((err as { code?: unknown }).code === "TASK_CONTENT") throw err;
    throw retryError(`git failed in ${worktreePath}:\n${describeError(err)}`);
  }
}

/** The config to test a merge with. Throws what the user has to fix first; the controls it names are in the desktop app under Settings > Project. */
export function approvedConfig(workspace: Workspace, outcome = "a merge cannot be tested"): AcpProjectConfig {
  const { name, rootPath } = workspace;
  let config: AcpProjectConfig | null;
  try {
    config = loadAcpConfig(rootPath);
  } catch (err: unknown) {
    throw retryError(`The .acp.yaml in ${rootPath} cannot be read. Fix it, then click "Reload project settings" in Settings > Project for ${name}:\n${describeError(err)}`);
  }
  if (!config || !Object.values(config.verify).some((commands) => commands.length > 0)) {
    throw retryError(`Workspace ${name} has no verify commands, so ${outcome}. Add one under verify.test, verify.build or ` +
      `verify.lint in ${path.join(rootPath, ".acp.yaml")} and commit it. Then, in Settings > Project, click "Reload project settings" ` +
      `and turn on "Allow project setup commands".`);
  }
  if (!workspace.allowBootstrapCommands) {
    throw retryError(`The .acp.yaml commands of workspace ${name} are not approved, so ${outcome}. Review them, then turn on "Allow project setup commands" in Settings > Project.`);
  }
  if (!verificationCommandsApproved(workspace, config)) {
    throw retryError(`The .acp.yaml commands of workspace ${name} have changed since they were approved. Review them, then click "Reload project settings" in Settings > Project.`);
  }
  return config;
}

/** Commits the task's work. Returns ignored files at blocked paths, which are in no commit. */
export async function commitTaskWork(worktreeManager: WorktreeManager, rootPath: string, worktreePath: string, message: string,
  rules: PathRules): Promise<string[]> {
  await gitStep(worktreePath, worktreeManager.commitAll(worktreePath, message, rules.blocked));
  return checkLeftovers(worktreeManager, rootPath, worktreePath, rules);
}

/** Refuses a branch whose commits must not reach mainBranch. */
export async function checkBranch(worktreeManager: WorktreeManager, worktreePath: string, mainBranch: string, rules: PathRules): Promise<void> {
  // The worker may have committed these itself.
  const { files, gitlinks, removedGitlinks } = await worktreeManager.listChangedFiles(worktreePath, mainBranch);
  if (gitlinks.length > 0) {
    throw new Error(`Commits on this branch link to other git repositories, whose contents would be lost:\n${gitlinks.join("\n")}`);
  }
  if (removedGitlinks.length > 0) {
    throw retryError(`Landing would remove these submodules from ${mainBranch}, which is never done automatically. Restore them in ` +
      `${worktreePath} with "git checkout ${mainBranch} -- .gitmodules <path>", or merge the branch yourself if they are meant to go:\n${removedGitlinks.join("\n")}`);
  }
  const denied = files.filter(rules.blocked);
  if (denied.length > 0) {
    throw new Error("Commits on this branch touch paths that must not be merged. Rewrite the branch so that no commit " +
      `contains them (git reset --soft ${mainBranch}, unstage them, commit again):\n${denied.join("\n")}`);
  }
  const unresolved = await worktreeManager.findCommittedConflicts(worktreePath, mainBranch, files);
  if (unresolved.length > 0) throw new Error(`Files still contain conflict markers:\n${unresolved.join("\n")}`);
}

/**
 * The worktree is deleted after landing, and the tests must not pass thanks to files that never land. Throws for
 * work the user would miss; returns ignored files at blocked paths, which are only reported.
 */
async function checkLeftovers(worktreeManager: WorktreeManager, rootPath: string, worktreePath: string, rules: PathRules): Promise<string[]> {
  // A file the root has too, such as an untouched bootstrap copy, is no loss.
  const ownWork = (rel: string) => rules.blocked(rel) && !rules.isEnvTarget(rel) &&
    !sameFile(path.join(rootPath, rel), path.join(worktreePath, rel));
  const edits = (await worktreeManager.listUncommitted(worktreePath)).filter(ownWork);
  if (edits.length > 0) {
    throw retryError("The task changed paths that are denied or set up by .acp.yaml. They are never merged and would be deleted " +
      `with the worktree. Save what you need, then delete or restore them in ${worktreePath}:\n${edits.join("\n")}`);
  }
  const links = (await worktreeManager.listUntrackedLinks(worktreePath)).filter((rel) => !rules.bootstrapped(rel));
  if (links.length > 0) {
    throw retryError("The task created symbolic links, which are never committed automatically and would be deleted with the worktree. " +
      `Commit the ones you need yourself and delete the others (the link, not its target) in ${worktreePath}:\n${links.join("\n")}`);
  }
  const ignored = await worktreeManager.listIgnored(worktreePath);
  const repos = await worktreeManager.listReposWithOwnWork(worktreePath, ignored, rules.bootstrapped);
  const advice = [
    ...(repos.submodules.length > 0 ? ["Submodules. Reset them or push the commits, but do not delete them: that would remove them from " +
      `the project:\n${repos.submodules.join("\n")}`] : []),
    ...(repos.ignored.length > 0 ? ["Other repositories. Push the commits, or save what you need and delete the repositories:\n" +
      repos.ignored.join("\n")] : [])
  ];
  if (advice.length > 0) {
    throw retryError("Git repositories in the worktree hold changes or commits that exist nowhere else and would be deleted with it, " +
      `in ${worktreePath}.\n\n${advice.join("\n\n")}`);
  }
  return ignored.filter((rel) => ownWork(rel) && !(rel.endsWith("/") && rules.bootstrapped(rel)));
}
