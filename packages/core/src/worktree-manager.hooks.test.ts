import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removeFolder, WorktreeManager } from "./worktree-manager.js";
import { tmpDirs, initTempRepo, cleanup, manager, git, write, head, repoWithWorktree, commitMain, hook } from "./worktree-manager.test.setup.js";

afterEach(cleanup);

describe("WorktreeManager hooks and locks", () => {
  it("kills a hanging hook of a commit or merge in the worktree", async () => {
    const { repo, wt } = await repoWithWorktree();
    // The limit also bounds the reset that undoes the killed merge, which can take more than a second on a busy Windows runner.
    const impatient = new WorktreeManager(5000);
    const survived = `${repo}-wt/survived`;
    const hang = `sleep 7; touch "${survived.replace(/\\/g, "/")}"`;
    write(wt, "a.txt", "x\n");
    hook(repo, "pre-commit", hang);
    await expect(impatient.commitAll(wt, "task", () => false)).rejects.toThrow(/timed out/);
    fs.rmSync(path.join(repo, ".git", "hooks", "pre-commit"));
    // The kill leaves nothing behind that would block the next attempt.
    expect(await manager.commitAll(wt, "task", () => false)).toBe(true);
    commitMain(repo, "b.txt", "b\n");
    hook(repo, "pre-merge-commit", hang);
    await expect(impatient.mergeBase(wt, "main")).rejects.toThrow(/timed out/);
    // Main's changes must not stay staged: the next commit would take them for the task's own.
    expect(git(wt, "status", "--porcelain")).toBe("");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(fs.existsSync(survived)).toBe(false);
  // About 22 s on a Windows runner, and twice that when the other test files keep it busy.
  }, 120_000);

  it("kills a hanging filter and removes the index lock it leaves, but not an older one", async () => {
    const { repo, wt } = await repoWithWorktree();
    const impatient = new WorktreeManager(1000);
    const lock = path.resolve(wt, git(wt, "rev-parse", "--git-path", "index.lock").trim());
    const filter = (kind: string, command: string) => git(repo, "config", `filter.slow.${kind}`, command);
    filter("clean", "cat"); filter("smudge", "sleep 3");
    commitMain(repo, ".gitattributes", "*.slow filter=slow\n");
    commitMain(repo, "x.slow", "x\n");
    await expect(impatient.mergeBase(wt, "main")).rejects.toThrow(/timed out/);
    expect(fs.existsSync(lock)).toBe(false);
    filter("smudge", "cat");
    // As the merge queue does; the killed merge had already written some of main's files.
    await manager.commitAll(wt, "task", () => false);
    expect(await manager.mergeBase(wt, "main")).toEqual({ ok: true });

    filter("clean", "sleep 3");
    write(wt, "y.slow", "y\n");
    await expect(impatient.commitAll(wt, "task", () => false)).rejects.toThrow(/timed out/);
    expect(fs.existsSync(lock)).toBe(false);
    filter("clean", "cat");
    fs.writeFileSync(lock, "");
    await expect(manager.commitAll(wt, "task", () => false)).rejects.toThrow(/index\.lock/);
    expect(fs.existsSync(lock)).toBe(true);
    fs.rmSync(lock);
    expect(await manager.commitAll(wt, "task", () => false)).toBe(true);
  }, 60_000);

  it("removes the other locks a killed git leaves, but not an older one or one of a branch that is not the task's", async () => {
    const { repo, wt } = await repoWithWorktree();
    const lock = (name: string) => path.resolve(wt, git(wt, "rev-parse", "--git-path", name).trim());
    const branch = git(wt, "symbolic-ref", "HEAD").trim();
    const [head, orig, own, main] = ["HEAD.lock", "ORIG_HEAD.lock", `${branch}.lock`, "refs/heads/main.lock"].map(lock);
    fs.writeFileSync(orig!, "");
    fs.utimesSync(orig!, new Date(0), new Date(0));
    write(wt, "a.txt", "x\n");
    // The hook stands for a git that dies while it holds them. exec, as Git Bash hides a child of its shell from the kill.
    hook(repo, "pre-commit", `${[head, own, main].map((file) => `: > "${file!.replace(/\\/g, "/")}"`).join("; ")}; exec sleep 3`);
    await expect(new WorktreeManager(1200).commitAll(wt, "task", () => false)).rejects.toThrow(/timed out/);
    expect([head, own, orig, main].map((file) => fs.existsSync(file!))).toEqual([false, false, true, true]);
    for (const file of [orig, main]) fs.rmSync(file!);
    fs.rmSync(path.join(repo, ".git", "hooks", "pre-commit"));
    expect(await manager.commitAll(wt, "task", () => false)).toBe(true);
  }, 40_000);
});

describe("removeFolder", () => {
  afterEach(() => vi.restoreAllMocks());
  const refused = (code: string) => Object.assign(new Error(code), { code });

  it("retries a removal that Windows refuses", async () => {
    const dir = initTempRepo();
    const rm = vi.spyOn(fs.promises, "rm").mockRejectedValueOnce(refused("EPERM")).mockRejectedValueOnce(refused("EPERM"));
    await removeFolder(dir, { delayMs: 1 });
    expect(rm).toHaveBeenCalledTimes(3);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("gives up after the last attempt, and at once on other errors", async () => {
    const rm = vi.spyOn(fs.promises, "rm").mockRejectedValue(refused("EBUSY"));
    await expect(removeFolder("x", { attempts: 3, delayMs: 1 })).rejects.toThrow("EBUSY");
    expect(rm).toHaveBeenCalledTimes(3);
    rm.mockClear().mockRejectedValue(refused("EIO"));
    await expect(removeFolder("x", { delayMs: 1 })).rejects.toThrow("EIO");
    expect(rm).toHaveBeenCalledTimes(1);
  });
});

describe("a git removal that fails half way", () => {
  // git is replaced by a shell script, which Windows would not run.
  it.skipIf(process.platform === "win32")("is finished when git already forgot the worktree", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "acp-git-"));
    tmpDirs.push(bin);
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
if [ "$1 $2" = "worktree remove" ]; then rm -rf "${path.join(repo, ".git", "worktrees", "task_m")}"; echo "error: failed to delete" >&2; exit 255; fi
exec ${real} "$@"
`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${PATH}`;
    try {
      await manager.removeWorktree(repo, wt, branch);
    } finally {
      process.env.PATH = PATH;
    }
    expect(fs.existsSync(wt)).toBe(false);
    expect(git(repo, "branch", "--list", branch)).toBe("");
  });
});

describe("removeWorktree with discardCommits", () => {
  it("removes commits that are on no other branch only when told to", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    write(wt, "work.txt", "x");
    git(wt, "add", ".");
    git(wt, "commit", "-m", "work");
    await expect(manager.removeWorktree(repo, wt, branch)).rejects.toMatchObject({ code: "UNLANDED" });
    await manager.removeWorktree(repo, wt, branch, true, true);
    expect(fs.existsSync(wt)).toBe(false);
    expect(git(repo, "branch", "--list", branch)).toBe("");
  });
});

describe("removeWorktree when git refuses to delete the branch", () => {
  it("reports it only when told to discard commits", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    const lock = path.join(repo, ".git", "refs", "heads", `${branch}.lock`);
    fs.writeFileSync(lock, "");
    await expect(manager.removeWorktree(repo, wt, branch, true, true)).rejects.toThrow(branch);
    await manager.removeWorktree(repo, wt, branch);
    fs.rmSync(lock);
    await manager.removeWorktree(repo, wt, branch, true, true);
    expect(git(repo, "branch", "--list", branch)).toBe("");
  });
});

describe("unstageSnapshot", () => {
  it("turns a snapshot commit back into uncommitted changes", async () => {
    const { wt, mgr } = await (async () => ({ ...(await repoWithWorktree()), mgr: new WorktreeManager() }))();
    write(wt, "gone.txt", "gone\n");
    git(wt, "add", "gone.txt");
    git(wt, "commit", "-m", "work");
    const base = head(wt);
    write(wt, "README.md", "changed\n");
    fs.rmSync(path.join(wt, "gone.txt"));
    write(wt, "new.txt", "new\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-m", "checkpoint");

    await mgr.unstageSnapshot(wt);

    expect(head(wt)).toBe(base);
    expect(git(wt, "status", "--porcelain").split("\n").filter(Boolean).sort()).toEqual([" D gone.txt", " M README.md", "?? new.txt"]);
  });
});
