import { TaskSchema, WorkspaceSchema, type Artifact } from "@acp/shared";
import { describe, expect, it, vi } from "vitest";
import { createTaskDiffSummaryService, summarizeUnifiedDiff, type TaskDiffSummaryServiceDeps } from "./diff-summary.js";

const singleFileDiff = [
  "diff --git a/first.txt b/first.txt",
  "--- a/first.txt",
  "+++ b/first.txt",
  "@@ -1,2 +1,3 @@",
  " context",
  "-before",
  "\\ No newline at end of file",
  "+after",
  "+extra"
].join("\n");

const emptySummary = { available: true, files: [], totalAdded: 0, totalRemoved: 0, fileCount: 0 };
const unavailableSummary = { ...emptySummary, available: false };

describe("summarizeUnifiedDiff", () => {
  it("counts changes across files and multiple hunks", () => {
    const diff = [
      singleFileDiff,
      "diff --git a/second.txt b/second.txt",
      "--- a/second.txt",
      "+++ b/second.txt",
      "@@ -1,2 +1 @@",
      "-before",
      "-also before",
      "+after",
      "@@ -10 +9 @@",
      "-last before",
      "+last after"
    ].join("\n");

    expect(summarizeUnifiedDiff(diff)).toEqual({
      available: true,
      files: [
        { path: "first.txt", added: 2, removed: 1 },
        { path: "second.txt", added: 2, removed: 3 }
      ],
      totalAdded: 4,
      totalRemoved: 4,
      fileCount: 2
    });
  });

  it("uses the destination for added and renamed files and the source for deleted files", () => {
    const diff = [
      "diff --git a/new file.txt b/new file.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new file.txt\t",
      "@@ -0,0 +1 @@",
      "+added",
      "diff --git a/old file.txt b/old file.txt",
      "deleted file mode 100644",
      "--- a/old file.txt\t",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-deleted",
      "diff --git a/before.txt b/after.txt",
      "similarity index 100%",
      "rename from before.txt",
      "rename to after.txt"
    ].join("\n");

    expect(summarizeUnifiedDiff(diff).files).toEqual([
      { path: "new file.txt", added: 1, removed: 0 },
      { path: "old file.txt", added: 0, removed: 1 },
      { path: "after.txt", added: 0, removed: 0 }
    ]);
  });

  it("decodes quoted paths including escaped quotes and octal UTF-8 bytes", () => {
    const diff = [
      String.raw`diff --git "a/old\" name.txt" "b/old\" name.txt"`,
      String.raw`--- "a/old\" name.txt"`,
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-deleted",
      "diff --git a/before.txt b/after.txt",
      String.raw`rename to "caf\303\251\tnew.txt"`,
      String.raw`diff --git "a/spaced\tfile.txt" "b/spaced\tfile.txt"`,
      String.raw`+++ "b/spaced\tfile.txt"`
    ].join("\r\n");

    expect(summarizeUnifiedDiff(diff).files).toEqual([
      { path: 'old" name.txt', added: 0, removed: 1 },
      { path: "café\tnew.txt", added: 0, removed: 0 },
      { path: "spaced\tfile.txt", added: 0, removed: 0 }
    ]);
  });

  it("includes files with binary markers and gives them zero line counts", () => {
    const diff = [
      "diff --git a/dir b/image.bin b/dir b/image.bin",
      "Binary files a/dir b/image.bin and b/dir b/image.bin differ",
      "diff --git a/patch.bin b/patch.bin",
      "GIT binary patch",
      "literal 1",
      "+binary payload",
      "-binary payload",
      singleFileDiff
    ].join("\n");

    expect(summarizeUnifiedDiff(diff)).toEqual({
      available: true,
      files: [
        { path: "dir b/image.bin", added: 0, removed: 0 },
        { path: "patch.bin", added: 0, removed: 0 },
        { path: "first.txt", added: 2, removed: 1 }
      ],
      totalAdded: 2,
      totalRemoved: 1,
      fileCount: 3
    });
  });

  it("ignores file headers, context, and lines outside hunk ranges", () => {
    const diff = [
      "diff --git a/file.txt b/file.txt",
      "--- a/file.txt",
      "+++ b/file.txt",
      "+outside",
      "-outside",
      "@@ -1,2 +1,2 @@",
      " +context",
      " -context",
      "+after hunk",
      "-after hunk"
    ].join("\n");

    expect(summarizeUnifiedDiff(diff).files).toEqual([{ path: "file.txt", added: 0, removed: 0 }]);
  });

  it.each(["", "  \r\n\t\n"])("returns an empty summary for %j", (diff) => {
    expect(summarizeUnifiedDiff(diff)).toEqual(emptySummary);
  });
});

const initialTime = "2026-01-01T00:00:00.000Z";
const laterTime = "2026-01-02T00:00:00.000Z";

const task = TaskSchema.parse({
  id: "task-1",
  workspaceId: "workspace-1",
  prompt: "Update the file",
  status: "queued",
  worktreePath: "/worktrees/task-1",
  branchName: "task-1",
  createdAt: initialTime,
  updatedAt: initialTime
});

const workspace = WorkspaceSchema.parse({
  id: task.workspaceId,
  name: "Workspace",
  rootPath: "/workspace",
  mainBranch: "trunk",
  createdAt: initialTime,
  updatedAt: initialTime
});

const olderBundle: Artifact = {
  id: "evidence-1",
  kind: "evidence_bundle",
  title: "Evidence",
  workspaceId: task.workspaceId,
  taskId: task.id,
  runId: null,
  createdAt: initialTime,
  payload: { checks: [], audit: null, riskyFiles: [], diffLineCount: 3 }
};

const latestBundle: Artifact = {
  ...olderBundle,
  id: "evidence-2",
  createdAt: laterTime,
  payload: { ...olderBundle.payload, diffLineCount: 9 }
};

function setup(maxEntries?: number) {
  const repo = {
    getTask: vi.fn<TaskDiffSummaryServiceDeps["repo"]["getTask"]>().mockReturnValue(task),
    getTaskWorkspace: vi.fn().mockReturnValue(workspace),
    listArtifactsByTask: vi.fn<TaskDiffSummaryServiceDeps["repo"]["listArtifactsByTask"]>().mockReturnValue([])
  };
  const getDiff = vi.fn<TaskDiffSummaryServiceDeps["worktreeManager"]["getDiff"]>().mockResolvedValue(singleFileDiff);
  const pathExists = vi.fn<(targetPath: string) => boolean>().mockReturnValue(true);
  const service = createTaskDiffSummaryService({ repo, worktreeManager: { getDiff }, pathExists, maxEntries });
  return { repo, getDiff, pathExists, service };
}

describe("createTaskDiffSummaryService", () => {
  it("reuses the summary for the same task version and reloads it when updatedAt changes", async () => {
    const { service, repo, getDiff } = setup();

    const first = await service.getSummary(task.id);
    expect(first).toEqual(summarizeUnifiedDiff(singleFileDiff));
    expect(await service.getSummary(task.id)).toBe(first);
    expect(getDiff).toHaveBeenCalledTimes(1);
    expect(getDiff).toHaveBeenCalledWith(task.worktreePath, "trunk");

    repo.getTask.mockReturnValue({ ...task, updatedAt: laterTime });
    getDiff.mockResolvedValue("");
    expect(await service.getSummary(task.id)).toEqual(emptySummary);
    expect(getDiff).toHaveBeenCalledTimes(2);
  });

  it("evicts the oldest entry when the cache reaches its limit", async () => {
    const { service, repo, getDiff } = setup(2);
    repo.getTask.mockImplementation((id) => ({ ...task, id }));

    await service.getSummary("task-1");
    await service.getSummary("task-2");
    await service.getSummary("task-1");
    await service.getSummary("task-3");
    await service.getSummary("task-2");
    expect(getDiff).toHaveBeenCalledTimes(3);

    await service.getSummary("task-1");
    expect(getDiff).toHaveBeenCalledTimes(4);
  });

  it("uses the latest evidence bundle for a deleted worktree and caches the fallback", async () => {
    const { service, repo, getDiff, pathExists } = setup();
    pathExists.mockReturnValue(false);
    repo.listArtifactsByTask.mockReturnValue([
      olderBundle, latestBundle, { ...latestBundle, id: "audit-1", kind: "audit_report" }
    ]);

    const summary = await service.getSummary(task.id);
    expect(summary).toEqual({ ...unavailableSummary, diffLineCount: 9 });
    expect(await service.getSummary(task.id)).toBe(summary);
    expect(pathExists).toHaveBeenCalledWith(task.worktreePath);
    expect(repo.listArtifactsByTask).toHaveBeenCalledExactlyOnceWith(task.id);
    expect(getDiff).not.toHaveBeenCalled();
  });

  it("returns an unavailable summary for a task without a worktree or evidence bundle", async () => {
    const { service, repo, getDiff, pathExists } = setup();
    repo.getTask.mockReturnValue({ ...task, worktreePath: null });

    expect(await service.getSummary(task.id)).toEqual(unavailableSummary);
    expect(pathExists).not.toHaveBeenCalled();
    expect(getDiff).not.toHaveBeenCalled();
  });

  it.each([{ diffLineCount: 9 }, { ...latestBundle.payload, diffLineCount: 0 }])(
    "omits the line count when the latest bundle has invalid or zero-count evidence (%j)",
    async (payload) => {
      const { service, repo, pathExists } = setup();
      pathExists.mockReturnValue(false);
      repo.listArtifactsByTask.mockReturnValue([olderBundle, { ...latestBundle, payload }]);

      expect(await service.getSummary(task.id)).toEqual(unavailableSummary);
    }
  );

  it("uses evidence when getDiff throws after the existence check without caching transient failure", async () => {
    const { service, repo, getDiff } = setup();
    getDiff.mockRejectedValueOnce(new Error("Worktree diff unavailable"));
    repo.listArtifactsByTask.mockReturnValue([latestBundle]);

    expect(await service.getSummary(task.id)).toEqual({ ...unavailableSummary, diffLineCount: 9 });
    expect(getDiff).toHaveBeenCalledTimes(1);

    getDiff.mockResolvedValueOnce(singleFileDiff);
    expect(await service.getSummary(task.id)).toEqual(summarizeUnifiedDiff(singleFileDiff));
    expect(getDiff).toHaveBeenCalledTimes(2);
  });

  it("invalidates a cached live summary if the worktree is removed", async () => {
    const { service, repo, getDiff, pathExists } = setup();
    repo.listArtifactsByTask.mockReturnValue([latestBundle]);
    expect(await service.getSummary(task.id)).toEqual(summarizeUnifiedDiff(singleFileDiff));
    pathExists.mockReturnValue(false);
    expect(await service.getSummary(task.id)).toEqual({ ...unavailableSummary, diffLineCount: 9 });
    expect(getDiff).toHaveBeenCalledTimes(1);
  });

  it("expires cached live summaries after liveTtlMs", async () => {
    let clock = 0;
    const repo = {
      getTask: vi.fn<TaskDiffSummaryServiceDeps["repo"]["getTask"]>().mockReturnValue(task),
      getTaskWorkspace: vi.fn().mockReturnValue(workspace),
      listArtifactsByTask: vi.fn<TaskDiffSummaryServiceDeps["repo"]["listArtifactsByTask"]>().mockReturnValue([])
    };
    const getDiff = vi.fn<TaskDiffSummaryServiceDeps["worktreeManager"]["getDiff"]>().mockResolvedValue(singleFileDiff);
    const service = createTaskDiffSummaryService({
      repo,
      worktreeManager: { getDiff },
      pathExists: () => true,
      now: () => clock,
      liveTtlMs: 5_000
    });
    await service.getSummary(task.id);
    clock = 4_999;
    await service.getSummary(task.id);
    expect(getDiff).toHaveBeenCalledTimes(1);
    clock = 5_000;
    await service.getSummary(task.id);
    expect(getDiff).toHaveBeenCalledTimes(2);
  });

  it("counts hunk lines that begin with +++ or --- as real additions and removals", () => {
    const diff = [
      "diff --git a/note.md b/note.md",
      "--- a/note.md",
      "+++ b/note.md",
      "@@ -1 +1 @@",
      "---- old marker",
      "++++ new marker"
    ].join("\n");
    expect(summarizeUnifiedDiff(diff)).toEqual({
      available: true,
      files: [{ path: "note.md", added: 1, removed: 1 }],
      totalAdded: 1,
      totalRemoved: 1,
      fileCount: 1
    });
  });

  it("returns null for a missing task without looking up its workspace or artifacts", async () => {
    const { service, repo, getDiff } = setup();
    repo.getTask.mockReturnValue(null);

    expect(await service.getSummary("missing")).toBeNull();
    expect(repo.getTaskWorkspace).not.toHaveBeenCalled();
    expect(repo.listArtifactsByTask).not.toHaveBeenCalled();
    expect(getDiff).not.toHaveBeenCalled();
  });
});
