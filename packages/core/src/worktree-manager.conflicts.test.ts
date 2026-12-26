import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorktreeManager } from "./worktree-manager.js";
import { tmpDirs, cleanup, manager, git, write, read, head, repoWithWorktree, commitMain } from "./worktree-manager.test.setup.js";

afterEach(cleanup);

describe("WorktreeManager conflicts and links", () => {
  it("lists links the worker created once, by the link itself", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(repo, ".git/info/exclude", "ignored\n");
    const target = path.join(repo, "..", `${path.basename(repo)}-target`);
    fs.mkdirSync(path.join(target, "deep"), { recursive: true });
    tmpDirs.push(target);
    for (const name of ["one.txt", "two.txt", "deep/three.txt"]) fs.writeFileSync(path.join(target, name), "x\n");
    fs.symlinkSync(target, path.join(wt, "linked"), "junction");
    fs.symlinkSync(target, path.join(wt, "ignored"), "junction");
    write(wt, "a.txt", "x\n");
    expect(await manager.listUntrackedLinks(wt)).toEqual(["linked"]);
    expect(await manager.listUncommitted(wt)).toEqual(["a.txt"]);
  });

  it("repairs a branch name stored as heads/<name>, but not a branch that is called so", async () => {
    const { repo } = await repoWithWorktree();
    expect(await manager.repairBranchName(repo, "heads/main")).toBe("main");
    expect(await manager.repairBranchName(repo, "main")).toBe("main");
    expect(await manager.repairBranchName(repo, "heads/gone")).toBe("heads/gone");
    git(repo, "branch", "heads/main");
    expect(await manager.repairBranchName(repo, "heads/main")).toBe("heads/main");
  });

  it.each(["abortUnresolvedMerge", "commitAll"] as const)("does not conclude mergeBase's own binary conflict after a crash (%s)", async (next) => {
    const { repo, wt } = await repoWithWorktree();
    fs.writeFileSync(path.join(wt, "b.bin"), Buffer.from([0, 1]));
    await manager.commitAll(wt, "task", () => false);
    fs.writeFileSync(path.join(repo, "b.bin"), Buffer.from([0, 2]));
    git(repo, "add", "b.bin"); git(repo, "commit", "-m", "main");
    // As if the daemon died between the conflict and its undo.
    const crashing = new WorktreeManager();
    vi.spyOn(crashing as unknown as { undoMerge: () => Promise<void> }, "undoMerge").mockRejectedValue(new Error("crash"));
    await expect(crashing.mergeBase(wt, "main")).rejects.toThrow("crash");
    const before = head(wt);

    if (next === "commitAll") expect(await manager.commitAll(wt, "merge", () => false)).toBe(false);
    else await manager.abortUnresolvedMerge(wt);
    expect(head(wt)).toBe(before);
    expect(git(wt, "status", "--porcelain")).toBe("");
    expect(await manager.mergeBase(wt, "main")).toEqual({ ok: false, conflicts: ["b.bin"] });
  });

  it.each(["abortUnresolvedMerge", "commitAll"] as const)("keeps a conflict an agent resolved after mergeBase failed to undo it (%s)", async (next) => {
    for (const isStaged of [false, true]) {
      const { repo, wt } = await repoWithWorktree();
      write(wt, "README.md", "task\n");
      await manager.commitAll(wt, "task", () => false);
      commitMain(repo, "README.md", "main\n");
      const failing = new WorktreeManager();
      vi.spyOn(failing as unknown as { undoMerge: () => Promise<void> }, "undoMerge").mockRejectedValue(new Error("crash"));
      await expect(failing.mergeBase(wt, "main")).rejects.toThrow("crash");
      // Staged: the agent took over without a new merge, so the marker file is still there.
      if (!isStaged) await manager.startConflictMerge(wt, "main");
      write(wt, "README.md", "resolved\n");
      if (isStaged) git(wt, "add", "README.md");
      if (next === "abortUnresolvedMerge") await manager.abortUnresolvedMerge(wt);
      expect(await manager.commitAll(wt, "merge", () => false)).toBe(true);
      expect(read(wt, "README.md")).toBe("resolved\n");
      expect(head(wt, "HEAD^2")).toBe(head(repo, "main"));
    }
  });

  it("accepts marker lines a file always had, but not those a merge left", async () => {
    const { repo, wt } = await repoWithWorktree();
    const doc = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n";
    write(wt, "doc.md", `${doc}1\n2\n3\n4\n5\n`);
    expect(await manager.commitAll(wt, "doc", () => false)).toBe(true);
    await manager.land(repo, "main", "refs/heads/acp/task_m");
    // Both sides edit the file, so the merge result differs from each of them.
    write(wt, "doc.md", `${doc}one\n2\n3\n4\n5\n`); write(wt, "README.md", "task\n");
    await manager.commitAll(wt, "task", () => false);
    commitMain(repo, "doc.md", `${doc}1\n2\n3\n4\nfive\n`);
    expect(await manager.mergeBase(wt, "main")).toEqual({ ok: true });
    expect(await manager.findCommittedConflicts(wt, "main", ["doc.md", "README.md"])).toEqual([]);

    commitMain(repo, "README.md", "main\n");
    await manager.startConflictMerge(wt, "main");
    git(wt, "commit", "-am", "worker");
    expect(await manager.findCommittedConflicts(wt, "main", ["doc.md", "README.md"])).toEqual(["README.md"]);
  });

  it("finds a conflicted file that was committed after the merge itself was dropped", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "README.md", "task\n");
    await manager.commitAll(wt, "task", () => false);
    commitMain(repo, "README.md", "main\n");
    await manager.startConflictMerge(wt, "main");
    git(wt, "reset"); git(wt, "commit", "-am", "worker");
    expect(await manager.findCommittedConflicts(wt, "main", ["README.md"])).toEqual(["README.md"]);
  });

  it("aborts an interrupted merge only while conflict markers remain", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "README.md", "task\n");
    await manager.commitAll(wt, "task", () => false);
    commitMain(repo, "README.md", "main\n");
    await manager.startConflictMerge(wt, "main");
    write(wt, "README.md", "resolved\n");
    await manager.abortUnresolvedMerge(wt);
    expect(read(wt, "README.md")).toBe("resolved\n");
    expect(await manager.commitAll(wt, "merge", () => false)).toBe(true);
    expect(head(wt, "HEAD^2")).toBe(head(repo, "main"));
  });
});
