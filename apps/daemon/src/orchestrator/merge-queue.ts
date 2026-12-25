import fs from "node:fs";
import path from "node:path";
import type { AcpProjectConfig, Task, Workspace } from "@acp/shared";
import { buildTaskEnv, effectiveDenyPaths, loadAcpConfig, matchDenyPath, scrubSecretsAndPii, type WorktreeManager } from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";
import { verificationCommandsApproved, type RunOrchestrator } from "./run-orchestrator.js";
import type { Playbooks } from "./playbooks.js";
import { runVerifyCommands } from "./verification-gate.js";

// Inbox details are cut at 4000 characters; the end of the output is the part that explains a failure.
const MAX_REPORT_TAIL = 3000;
const MAX_LISTED_FILES = 20;
const MAX_NOTE = 2000;
const DEFAULT_MAX_LEFTOVER_BYTES = 100 * 1024 * 1024;

export interface MergeQueueDeps {
  repo: DaemonRepository;
  orchestrator: RunOrchestrator;
  worktreeManager: WorktreeManager;
  dataDir: string;
  /** Files that appear during the tests are only copied up to this size in total. */
  maxLeftoverBytes?: number;
  playbooks?: Playbooks;
}

interface PathRules {
  /** Must never reach main: denied, or put into the worktree by the bootstrap. */
  blocked: (rel: string) => boolean;
  bootstrapped: (rel: string) => boolean;
  /** Rendered anew for every task, so it always differs. */
  isEnvTarget: (rel: string) => boolean;
}

export function pathRules(config: AcpProjectConfig): PathRules {
  const denyPaths = effectiveDenyPaths(config);
  const normalize = (rel: string) => path.posix.normalize(rel.replace(/\\/g, "/")).replace(/\/$/, "").toLowerCase();
  const { link, copy } = config.bootstrap;
  const envTarget = config.env.template ? normalize(config.env.target) : null;
  const targets = [...link, ...copy, ...(envTarget ? [envTarget] : [])].map(normalize);
  const bootstrapped = (rel: string) => targets.some((target) => `${normalize(rel)}/`.startsWith(`${target}/`));
  return {
    blocked: (rel) => matchDenyPath(rel, denyPaths) || bootstrapped(rel),
    bootstrapped,
    isEnvTarget: (rel) => normalize(rel) === envTarget
  };
}

function sameFile(a: string, b: string): boolean {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

/** Stops counting once the limit is passed. */
async function sizeWithin(file: string, limit: number): Promise<number> {
  const stat = await fs.promises.lstat(file);
  if (!stat.isDirectory()) return stat.size;
  let size = 0;
  for (const name of await fs.promises.readdir(file)) {
    size += await sizeWithin(path.join(file, name), limit - size);
    if (size > limit) break;
  }
  return size;
}

export function listFiles(files: string[]): string {
  const more = files.length - MAX_LISTED_FILES;
  return files.slice(0, MAX_LISTED_FILES).join("\n") + (more > 0 ? `\nand ${more} more` : "");
}

export function commitMessage(task: Task): string {
  const subject = scrubSecretsAndPii(task.prompt).text.trim().split(/\r?\n/)[0]!.slice(0, 72);
  return `acp: ${subject}\n\nTask: ${task.id}`;
}

/** Hooks and git explain themselves on stdout or stderr; the error message only carries stderr. */
function describeError(err: unknown): string {
  const { message, stdout } = err as { message?: string; stdout?: string };
  return [message ?? String(err), stdout].filter(Boolean).join("\n");
}

/** A failure outside the task's content: approving its inbox item retries the merge without starting an agent. */
function retryError(message: string): Error {
  return Object.assign(new Error(message), { retry: true });
}

/** A hook, a timeout or a missing identity is not for an agent to fix; conflict markers and nested repositories are. */
async function gitStep<T>(worktreePath: string, step: Promise<T>): Promise<T> {
  try {
    return await step;
  } catch (err: unknown) {
    if ((err as { code?: unknown }).code === "TASK_CONTENT") throw err;
    throw retryError(`git failed in ${worktreePath}:\n${describeError(err)}`);
  }
}

/** The config to test a merge with. Throws what the user has to fix first; the controls it names are in the desktop app under Settings > Project. */
function approvedConfig(workspace: Workspace): AcpProjectConfig {
  const { name, rootPath } = workspace;
  let config: AcpProjectConfig | null;
  try {
    config = loadAcpConfig(rootPath);
  } catch (err: unknown) {
    throw retryError(`The .acp.yaml in ${rootPath} cannot be read. Fix it, then click "Reload project settings" in Settings > Project for ${name}:\n${describeError(err)}`);
  }
  if (!config || !Object.values(config.verify).some((commands) => commands.length > 0)) {
    throw retryError(`Workspace ${name} has no verify commands, so a merge cannot be tested. Add one under verify.test, verify.build or ` +
      `verify.lint in ${path.join(rootPath, ".acp.yaml")} and commit it. Then, in Settings > Project, click "Reload project settings" ` +
      `and turn on "Allow project setup commands".`);
  }
  if (!workspace.allowBootstrapCommands) {
    throw retryError(`The .acp.yaml commands of workspace ${name} are not approved, so a merge cannot be tested. Review them, then turn on "Allow project setup commands" in Settings > Project.`);
  }
  if (!verificationCommandsApproved(workspace, config)) {
    throw retryError(`The .acp.yaml commands of workspace ${name} have changed since they were approved. Review them, then click "Reload project settings" in Settings > Project.`);
  }
  return config;
}

interface Landed {
  /** The config it landed with. */
  config: AcpProjectConfig;
  /** Ignored files at blocked paths: not merged, and deleted with the worktree. */
  dropped: string[];
  /** About files that are in no commit because they appeared while the tests ran. */
  lateNote: string | null;
  /** They were too large to copy, so they stay where they are. */
  keepWorktree: boolean;
}

/** Lands finished task branches on the main branch, one at a time per workspace. */
export class MergeQueue {
  private readonly draining = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(private readonly deps: MergeQueueDeps) {}

  get isActive(): boolean {
    return this.draining.size > 0;
  }

  /** Why no task of the workspace can be merged at the moment, or null. */
  blocker(workspaceId: string): string | null {
    try {
      approvedConfig(this.deps.repo.getWorkspace(workspaceId)!);
      return null;
    } catch (err: unknown) {
      return scrubSecretsAndPii((err as Error).message).text;
    }
  }

  enqueue(taskId: string): Task {
    const { repo, orchestrator } = this.deps;
    const task = repo.getTask(taskId);
    if (!task) throw Object.assign(new Error("Task not found"), { code: "NOT_FOUND" });
    if (task.status !== "ready_to_merge" || !task.worktreePath || task.mergeQueuedAt) {
      throw Object.assign(new Error(`Task ${taskId} is not ready to merge or already queued`), { code: "CONFLICT" });
    }
    // Refused here, not in the queue: an inbox item would come back on every approval until the config is fixed.
    const blocker = this.blocker(task.workspaceId);
    if (blocker) throw Object.assign(new Error(blocker), { code: "CONFLICT" });
    repo.setMergeQueuedAt(taskId, new Date().toISOString());
    orchestrator.emitEvent(taskId, null, "merge.queued", {});
    // Same status: only broadcasts the queued flag.
    orchestrator.setTaskStatus(taskId, "ready_to_merge");
    const { workspaceId } = task;
    if (!this.draining.has(workspaceId)) {
      this.draining.set(workspaceId, Promise.resolve().then(() => this.drain(workspaceId))
        .catch((err: unknown) => console.error("[acp-daemon] merge queue failed:", err)));
    }
    return repo.getTask(taskId)!;
  }

  async whenIdle(workspaceId: string): Promise<void> {
    await this.draining.get(workspaceId);
  }

  /** Takes no further item and waits for the current one. Reconcile releases the rest on the next start. */
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all(this.draining.values());
  }

  private async drain(workspaceId: string): Promise<void> {
    try {
      while (!this.stopped) {
        const [next] = this.deps.repo.listMergeQueued(workspaceId);
        if (!next) return;
        await this.process(next.id);
      }
    } finally {
      // Synchronous with the empty check above, so an enqueue can never miss a queue that is about to end.
      this.draining.delete(workspaceId);
    }
  }

  private process(taskId: string): Promise<void> {
    const { repo, orchestrator } = this.deps;
    return orchestrator.runExclusive(taskId, async (stopRequested) => {
      const task = repo.getTask(taskId)!;
      // Every path below ends with the flag cleared; it stays set while testing so reconcile can recognize a crash.
      if (task.status !== "ready_to_merge" || !task.mergeQueuedAt) {
        repo.setMergeQueuedAt(taskId, null);
        return;
      }
      orchestrator.setTaskStatus(taskId, "verifying");
      let landed: Landed | null;
      try {
        landed = await this.mergeAndLand(task, repo.getWorkspace(task.workspaceId)!, stopRequested);
      } catch (err: unknown) {
        repo.setMergeQueuedAt(taskId, null);
        const runId = repo.listTaskRuns(taskId).at(-1)?.id ?? null;
        const retry = (err as { retry?: unknown }).retry === true;
        const item = retry
          ? orchestrator.openInbox(taskId, runId, "merge_conflict", "Merge needs your action", "No agent will work on this. Deal with the " +
            `problem below yourself, then approve this item and enqueue the merge again.\n\n${describeError(err)}`, { retry: true })
          : orchestrator.openInbox(taskId, runId, "merge_conflict", "Merge failed", describeError(err),
            (err as { conflict?: unknown }).conflict === true ? { conflict: true } : {});
        orchestrator.emitEvent(taskId, null, "merge.failed", { inboxId: item.id, summary: item.detail });
        return;
      }
      repo.setMergeQueuedAt(taskId, null);
      if (!landed) {
        orchestrator.setTaskStatus(taskId, "ready_to_merge");
        orchestrator.emitEvent(taskId, null, "merge.failed", { summary: "Stopped before landing" });
        return;
      }
      if (landed.keepWorktree) repo.setTaskPortBase(taskId, null);
      orchestrator.setTaskStatus(taskId, "done");
      if (!landed.keepWorktree) await orchestrator.removeTaskWorktree(taskId, landed.config);
      const notes = [
        ...(landed.dropped.length > 0 ? [`Not merged, because the paths are denied or set up by .acp.yaml: ${landed.dropped.join(", ")}`] : []),
        ...(landed.lateNote ? [`Not merged, because the files appeared while the merge was tested. ${landed.lateNote}`] : [])
      ];
      orchestrator.emitEvent(taskId, null, "merge.completed", notes.length === 0 ? {} : { summary: notes.join("\n") });
    });
  }

  /**
   * Returns null when the task was stopped before main was touched.
   * Any failure is thrown with the report for the inbox as its message.
   */
  private async mergeAndLand(task: Task, workspace: Workspace, stopRequested: () => boolean): Promise<Landed | null> {
    const { orchestrator, worktreeManager, dataDir } = this.deps;
    const { rootPath, mainBranch } = workspace;
    const worktreePath = task.worktreePath!;
    const taskEnv = task.portBase ? buildTaskEnv({ taskId: task.id, portBase: task.portBase, dataDir }) : {};
    let dropped: string[] = [];
    for (let attempt = 0; ; attempt++) {
      const config = approvedConfig(workspace);
      const rules = pathRules(config);
      // Once: on a retry the worktree also holds whatever the test commands left behind.
      if (attempt === 0) {
        await gitStep(worktreePath, worktreeManager.commitAll(worktreePath, commitMessage(task), rules.blocked));
        dropped = await this.checkLeftovers(rootPath, worktreePath, rules);
      }
      const merge = await gitStep(worktreePath, worktreeManager.mergeBase(worktreePath, mainBranch));
      if (!merge.ok) {
        throw Object.assign(new Error(`Merging ${mainBranch} conflicts in:\n${merge.conflicts.join("\n")}`), { conflict: true });
      }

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

      // Exactly the tested commit lands, whatever happens to the branch meanwhile.
      const tested = await worktreeManager.headCommit(worktreePath);
      const checks = await runVerifyCommands(config, worktreePath, taskEnv);
      const failed = checks.find((check) => !check.ok);
      if (stopRequested()) {
        const summary = (await this.lateFilesNote(worktreePath, rules)).trim();
        if (summary) orchestrator.emitEvent(task.id, null, "task.warning", { summary });
        return null;
      }
      this.deps.playbooks?.record(task, checks);
      if (failed) {
        // The note shares the space of the output, whose end must survive.
        const note = (await this.lateFilesNote(worktreePath, rules)).slice(0, MAX_NOTE);
        throw new Error(`${failed.name} failed: ${failed.command}${note}\n\n${failed.outputTail.slice(-(MAX_REPORT_TAIL - note.length))}`);
      }
      try {
        await worktreeManager.land(rootPath, mainBranch, tested,
          (summary) => orchestrator.emitEvent(task.id, null, "task.warning", { summary }));
      } catch (err: unknown) {
        if ((err as { code?: unknown }).code !== "MAIN_MOVED" || attempt > 0) {
          throw retryError(`The tested branch could not be landed on ${mainBranch} in ${rootPath}. If git names files there, ` +
            `commit, stash or move them.${await this.lateFilesNote(worktreePath, rules)}\n\n${describeError(err)}`);
        }
        continue;
      }
      // The caller deletes the worktree and its branch next.
      if (await worktreeManager.hasUnlandedCommits(worktreePath, mainBranch, task.branchName!)) {
        throw retryError(`The tested commit ${tested} is on ${mainBranch}, but the task has commits that were added while it was tested ` +
          "or are on another branch. The worktree and branch are kept; approve and enqueue again to land the rest." + (await this.lateFilesNote(worktreePath, rules)));
      }
      return { config, dropped, ...(await this.saveLateFiles(task.id, worktreePath, mainBranch, rules)) };
    }
  }

  private async listLateFiles(worktreePath: string, rules: PathRules): Promise<string[]> {
    return (await this.deps.worktreeManager.listUncommitted(worktreePath)).filter((rel) => !rules.blocked(rel));
  }

  /** For every end after the tests ran without landing: the next attempt commits everything in the worktree, including what the tests left there. */
  private async lateFilesNote(worktreePath: string, rules: PathRules): Promise<string> {
    const late = await this.listLateFiles(worktreePath, rules).catch(() => []);
    if (late.length === 0) return "";
    return "\n\nThese files changed while the merge was tested, and the next attempt would commit them. Before that, delete or " +
      `restore those that do not belong to the task, in ${worktreePath}:\n${listFiles(late)}`;
  }

  /** Blocking on them would hold back every task of a project whose tests leave files behind. */
  private async saveLateFiles(taskId: string, worktreePath: string, mainBranch: string, rules: PathRules): Promise<Pick<Landed, "lateNote" | "keepWorktree">> {
    try {
      const late = (await this.listLateFiles(worktreePath, rules)).filter((rel) => fs.existsSync(path.join(worktreePath, rel)));
      if (late.length === 0) return { lateNote: null, keepWorktree: false };
      const limit = this.deps.maxLeftoverBytes ?? DEFAULT_MAX_LEFTOVER_BYTES;
      let size = 0;
      for (const rel of late) {
        size += await sizeWithin(path.join(worktreePath, rel), limit - size);
        // Not an inbox item: the tests would leave the same files again on every retry.
        if (size > limit) {
          return { keepWorktree: true, lateNote: `They are too large to be copied, so the worktree ${worktreePath} was kept. Save what you ` +
            `need, then remove it and its branch yourself:\n${listFiles(late)}` };
        }
      }
      const dir = path.join(this.deps.dataDir, "leftovers", taskId);
      for (const rel of late) await fs.promises.cp(path.join(worktreePath, rel), path.join(dir, rel), { recursive: true });
      return { lateNote: `They were saved to ${dir}`, keepWorktree: false };
    } catch (err: unknown) {
      throw retryError(`The task is on ${mainBranch}, but files that appeared in ${worktreePath} while it was tested could not be saved, ` +
        `so the worktree is kept. Save what you need, then approve and enqueue again.${await this.lateFilesNote(worktreePath, rules)}\n\n${describeError(err)}`);
    }
  }

  /**
   * The worktree is deleted after landing, and the tests must not pass thanks to files that never land. Throws for
   * work the user would miss; returns ignored files at blocked paths, which are only reported.
   */
  private async checkLeftovers(rootPath: string, worktreePath: string, rules: PathRules): Promise<string[]> {
    const { worktreeManager } = this.deps;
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
}
