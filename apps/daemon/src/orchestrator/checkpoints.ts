import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AcpProjectConfig, Checkpoint, Task, Workspace } from "@acp/shared";
import { captureWorktreeSnapshot, deleteCheckpointRefs, effectiveDenyPaths, matchDenyPath, WorktreeBootstrapManager } from "@acp/core";
import type { CheckpointStore } from "../db/checkpoint-store.js";
import { pathRules } from "./prepare-branch.js";

/** A denied directory can be a whole dependency tree; its files are compared up to this number. */
const MAX_DENIED_FILES = 5000;
const MAX_PER_TASK = 50;

const checkpointRef = (taskId: string, id: string) => `refs/acp/checkpoints/${taskId}/${id}`;

const digest = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** The contents of the denied files, by size, so that only a file of a matching size is ever hashed. */
function deniedContents(paths: string[]): Map<number, Set<string>> {
  const contents = new Map<number, Set<string>>();
  // Each config lists the same files.
  const queue = [...new Set(paths)];
  let count = 0;
  // Grows while it runs, so that the files of denied directories are included.
  for (const file of queue) {
    if (count >= MAX_DENIED_FILES) break;
    try {
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) {
        for (const name of fs.readdirSync(file)) queue.push(path.join(file, name));
      } else if (stat.isFile() && stat.size > 0) {
        count++;
        const known = contents.get(stat.size) ?? new Set<string>();
        contents.set(stat.size, known.add(digest(file)));
      }
    } catch {
      // Gone or unreadable: then nothing can be a copy made from it now.
    }
  }
  return contents;
}

/**
 * What a restore point never holds: paths that are denied or set up by .acp.yaml, in any of the configs, and exact
 * copies of denied files under another name. A changed or partial copy is not recognized.
 */
export function checkpointExclude(repoPath: string, worktreePath: string, configs: (AcpProjectConfig | null)[]): (rel: string) => boolean {
  const bootstrap = new WorktreeBootstrapManager();
  const rules = configs.map((config) => config
    ? pathRules(config).blocked
    : (rel: string) => matchDenyPath(rel, effectiveDenyPaths(null)));
  const denied = deniedContents(configs.flatMap((config) => bootstrap.collectDeniedAbsPaths(repoPath, worktreePath, config)));
  return (rel) => {
    if (rules.some((blocked) => blocked(rel))) return true;
    const file = path.join(worktreePath, rel);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    return Boolean(stat?.isFile() && denied.get(stat.size)?.has(digest(file)));
  };
}

export interface CaptureInput {
  task: Task;
  workspace: Workspace;
  configs: (AcpProjectConfig | null)[];
  runId: string | null;
  eventId: number | null;
  logOffset: number | null;
  label: string;
}

/** The restore points of tasks: a commit of the work folder under refs/acp/checkpoints and its database record. */
export class Checkpoints {
  constructor(private readonly deps: { store: CheckpointStore; timeoutMs?: number }) {}

  list(taskId: string): Checkpoint[] {
    return this.deps.store.listByTask(taskId);
  }

  get(id: string): Checkpoint | null {
    return this.deps.store.getById(id);
  }

  async capture({ task, workspace, configs, runId, eventId, logOffset, label }: CaptureInput): Promise<Checkpoint> {
    const { store } = this.deps;
    // Chosen before the capture, because the ref is named after it.
    const id = `ckp_${crypto.randomUUID().slice(0, 8)}`;
    const snapshot = await this.snapshot(task, workspace, configs, id);
    const parent = store.getLatestByTask(task.id) ??
      (task.parentCheckpointId ? store.getById(task.parentCheckpointId) : null);
    const checkpoint = store.insert({ id, taskId: task.id, runId, parentId: parent?.id ?? null, ...snapshot, eventId, logOffset, label });
    for (const old of store.deleteOldestBeyond(task.id, MAX_PER_TASK)) {
      await deleteCheckpointRefs(workspace.rootPath, checkpointRef(task.id, old.id));
    }
    return checkpoint;
  }

  /**
   * For a task whose changes are deleted. Deleting a task or workspace row drops the records but not the git refs,
   * so whatever removes such a row must call this first.
   */
  async deleteAll(workspace: Workspace, taskId: string): Promise<void> {
    // The whole prefix, which also covers the ref of a conflict check.
    await deleteCheckpointRefs(workspace.rootPath, `refs/acp/checkpoints/${taskId}`);
    this.deps.store.deleteOldestBeyond(taskId, 0);
  }

  /** A commit of the work folder as it is now, for a conflict check. It gets no record. */
  async probe(task: Task, workspace: Workspace, configs: (AcpProjectConfig | null)[]): Promise<string> {
    return (await this.snapshot(task, workspace, configs, "probe")).commitSha;
  }

  private snapshot(task: Task, workspace: Workspace, configs: (AcpProjectConfig | null)[], name: string) {
    const worktreePath = task.worktreePath!;
    return captureWorktreeSnapshot(worktreePath, checkpointRef(task.id, name),
      checkpointExclude(workspace.rootPath, worktreePath, configs), { timeoutMs: this.deps.timeoutMs });
  }
}
