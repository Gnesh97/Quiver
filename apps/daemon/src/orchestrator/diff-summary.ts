import fs from "node:fs";
import type { WorktreeManager } from "@acp/core";
import { EvidenceBundlePayloadSchema, type Task, type TaskDiffSummary, type TaskDiffSummaryFile } from "@acp/shared";
import type { DaemonRepository } from "../db/repository.js";

export function taskDiffBase<T extends string | undefined>(task: Task | null, mainBranch: T) {
  return task?.prHeadOid ? { commit: task.prHeadOid, upstream: mainBranch } : mainBranch;
}

const pathEscapes = {
  a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", '"': '"', "\\": "\\"
};

function decodePath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;

  return path.slice(1, -1).replace(/(?:\\[0-3][0-7]{2})+|\\([abfnrtv"\\])/g,
    (escape: string, character?: keyof typeof pathEscapes) => {
      if (character !== undefined) return pathEscapes[character];
      const bytes = escape.slice(1).split("\\").map((byte) => Number.parseInt(byte, 8));
      return Buffer.from(bytes).toString("utf8");
    });
}

function diffPaths(line: string): { oldPath: string; path: string } | null {
  // An unquoted path can contain spaces, including another " b/".
  const unchangedPath = /^diff --git a\/(.+) b\/\1$/.exec(line)?.[1];
  if (unchangedPath) return { oldPath: unchangedPath, path: unchangedPath };

  const paths = /^diff --git ("a\/(?:\\.|[^"\\])*"|a\/.+?) ("b\/(?:\\.|[^"\\])*"|b\/.+)$/.exec(line);
  if (!paths?.[1] || !paths[2]) return null;
  return { oldPath: decodePath(paths[1]).slice(2), path: decodePath(paths[2]).slice(2) };
}

export function summarizeUnifiedDiff(diff: string): TaskDiffSummary {
  const files: TaskDiffSummaryFile[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;
  let file: TaskDiffSummaryFile | undefined;
  let oldPath = "";
  let oldLines = 0;
  let newLines = 0;
  let binary = false;

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      file = undefined;
      oldLines = newLines = 0;
      binary = false;
      const paths = diffPaths(line);
      if (paths) {
        oldPath = paths.oldPath;
        file = { path: paths.path, added: 0, removed: 0 };
        files.push(file);
      }
      continue;
    }
    if (!file || binary) continue;

    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldLines = Number(hunk[1] ?? 1);
      newLines = Number(hunk[2] ?? 1);
      continue;
    }

    if (oldLines > 0 || newLines > 0) {
      switch (line[0]) {
        case "+":
          newLines--;
          file.added++;
          totalAdded++;
          break;
        case "-":
          oldLines--;
          file.removed++;
          totalRemoved++;
          break;
        case " ":
          oldLines--;
          newLines--;
          break;
        case "\\":
          // The missing-newline marker can appear between the old and new lines.
          break;
        default:
          oldLines = newLines = 0;
      }
      continue;
    }

    if (line.startsWith("rename to ")) {
      file.path = decodePath(line.slice("rename to ".length));
    } else if (line.startsWith("+++ ")) {
      const path = decodePath(line.slice(4).split("\t", 1)[0] ?? "");
      if (path === "/dev/null") file.path = oldPath;
      else if (path.startsWith("b/")) file.path = path.slice(2);
    } else if (line === "GIT binary patch" || (line.startsWith("Binary files ") && line.endsWith(" differ"))) {
      binary = true;
    }
  }

  return { available: true, files, totalAdded, totalRemoved, fileCount: files.length };
}

export interface TaskDiffSummaryServiceDeps {
  repo: Pick<DaemonRepository, "getTask" | "getWorkspace" | "listArtifactsByTask">;
  worktreeManager: Pick<WorktreeManager, "getDiff">;
  maxEntries?: number;
  pathExists?: (targetPath: string) => boolean;
  now?: () => number;
  liveTtlMs?: number;
}

export interface TaskDiffSummaryService {
  getSummary(taskId: string): Promise<TaskDiffSummary | null>;
}

export function createTaskDiffSummaryService(deps: TaskDiffSummaryServiceDeps): TaskDiffSummaryService {
  const requestedEntries = deps.maxEntries ?? 200;
  const maxEntries = Number.isFinite(requestedEntries) ? Math.max(0, Math.floor(requestedEntries)) : 200;
  const pathExists = deps.pathExists ?? fs.existsSync;
  const now = deps.now ?? Date.now;
  const liveTtlMs = deps.liveTtlMs ?? 5_000;
  const cache = new Map<string, { summary: TaskDiffSummary; expiresAt: number }>();

  async function loadSummary(task: Task): Promise<{ summary: TaskDiffSummary; cacheable: boolean }> {
    if (task.worktreePath && pathExists(task.worktreePath)) {
      const base = taskDiffBase(task, deps.repo.getWorkspace(task.workspaceId)?.mainBranch);
      try {
        return {
          summary: summarizeUnifiedDiff(await deps.worktreeManager.getDiff(task.worktreePath, base)),
          cacheable: true
        };
      } catch {
        // Transient git error or worktree removed mid-flight: do not cache failure.
        const bundle = deps.repo.listArtifactsByTask(task.id).findLast((artifact) => artifact.kind === "evidence_bundle");
        const diffLineCount = EvidenceBundlePayloadSchema.safeParse(bundle?.payload).data?.diffLineCount ?? 0;
        return {
          summary: {
            available: false,
            files: [],
            totalAdded: 0,
            totalRemoved: 0,
            fileCount: 0,
            ...(diffLineCount > 0 ? { diffLineCount } : {})
          },
          cacheable: false
        };
      }
    }

    const bundle = deps.repo.listArtifactsByTask(task.id).findLast((artifact) => artifact.kind === "evidence_bundle");
    const diffLineCount = EvidenceBundlePayloadSchema.safeParse(bundle?.payload).data?.diffLineCount ?? 0;
    return {
      summary: {
        available: false,
        files: [],
        totalAdded: 0,
        totalRemoved: 0,
        fileCount: 0,
        ...(diffLineCount > 0 ? { diffLineCount } : {})
      },
      cacheable: true
    };
  }

  return {
    async getSummary(taskId) {
      const task = deps.repo.getTask(taskId);
      if (!task) return null;

      const key = `${task.id}:${task.updatedAt}`;
      const cached = cache.get(key);
      if (
        cached &&
        (!cached.summary.available || (cached.expiresAt > now() && task.worktreePath && pathExists(task.worktreePath)))
      ) {
        return cached.summary;
      }
      if (cached) cache.delete(key);

      const { summary, cacheable } = await loadSummary(task);
      if (cacheable && maxEntries > 0) {
        cache.set(key, {
          summary,
          expiresAt: summary.available ? now() + liveTtlMs : Number.POSITIVE_INFINITY
        });
        if (cache.size > maxEntries) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
      }
      return summary;
    }
  };
}
