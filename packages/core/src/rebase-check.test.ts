import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkBranchRebaseStatus } from "./rebase-check.js";
import { cleanup, git, head, initTempRepo, write } from "./worktree-manager.test.setup.js";

afterEach(cleanup);

const commit = (repo: string, rel: string, text: string) => {
  write(repo, rel, text);
  git(repo, "add", "--", rel);
  git(repo, "commit", "-m", `change ${rel}`);
};

/** main and a branch "task" that starts at main, with main checked out. */
function repoWithBranch(files: Record<string, string> = {}): string {
  const repo = initTempRepo();
  git(repo, "config", "core.autocrlf", "false");
  // A global hooksPath or signing setup of the developer must not get in the way.
  git(repo, "config", "core.hooksPath", path.join(repo, ".git", "hooks"));
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "reset", "--hard");
  for (const [rel, text] of Object.entries(files)) commit(repo, rel, text);
  git(repo, "branch", "task");
  return repo;
}

const commitOn = (repo: string, branch: string, rel: string, text: string) => {
  git(repo, "checkout", "--quiet", branch);
  commit(repo, rel, text);
  git(repo, "checkout", "--quiet", "main");
};

describe("checkBranchRebaseStatus", () => {
  it("reports up_to_date for a branch that has the target", async () => {
    const repo = repoWithBranch();
    commitOn(repo, "task", "task.txt", "task\n");

    expect(await checkBranchRebaseStatus(repo, "main", "task"))
      .toEqual({ status: "up_to_date", ahead: 1, behind: 0, conflictingFiles: [] });
  });

  it("reports behind_clean", async () => {
    const repo = repoWithBranch();
    commitOn(repo, "task", "task.txt", "task\n");
    commit(repo, "main.txt", "main\n");

    expect(await checkBranchRebaseStatus(repo, "main", "task"))
      .toEqual({ status: "behind_clean", ahead: 1, behind: 1, conflictingFiles: [] });
  });

  it("reports the conflicting files", async () => {
    const file = "çalışma notu ğüşİ.txt";
    const repo = repoWithBranch({ [file]: "line\n", "other.txt": "other\n" });
    commitOn(repo, "task", file, "task line\n");
    commitOn(repo, "task", "task.txt", "task\n");
    commit(repo, file, "main line\n");

    expect(await checkBranchRebaseStatus(repo, "main", "task"))
      .toEqual({ status: "conflict", ahead: 2, behind: 1, conflictingFiles: [file] });
  });

  it("changes nothing", async () => {
    const repo = repoWithBranch({ "shared.txt": "line\n" });
    commitOn(repo, "task", "shared.txt", "task line\n");
    commit(repo, "shared.txt", "main line\n");
    write(repo, "README.md", "edited\n");
    write(repo, "staged.txt", "staged\n");
    git(repo, "add", "staged.txt");
    write(repo, "untracked.txt", "untracked\n");

    // status may refresh the index, so the index is read after it here and before it below.
    const status = git(repo, "status", "--porcelain");
    const index = fs.readFileSync(path.join(repo, ".git", "index"));
    const headFile = fs.readFileSync(path.join(repo, ".git", "HEAD"), "utf8");
    const commitSha = head(repo);

    expect((await checkBranchRebaseStatus(repo, "main", "task")).status).toBe("conflict");

    expect(fs.readFileSync(path.join(repo, ".git", "index"))).toEqual(index);
    expect(fs.readFileSync(path.join(repo, ".git", "HEAD"), "utf8")).toBe(headFile);
    expect(head(repo)).toBe(commitSha);
    expect(git(repo, "status", "--porcelain")).toBe(status);
    expect(fs.readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("main line\n");
    expect(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD"))).toBe(false);
  });

  it("rejects an unknown ref", async () => {
    const repo = repoWithBranch();
    commit(repo, "main.txt", "main\n");

    await expect(checkBranchRebaseStatus(repo, "main", "missing")).rejects.toThrow(/missing/);
    await expect(checkBranchRebaseStatus(repo, "missing", "task")).rejects.toThrow(/missing/);
    // Would otherwise be read by git as an option.
    await expect(checkBranchRebaseStatus(repo, "--all", "task")).rejects.toThrow(/invalid ref/i);
    await expect(checkBranchRebaseStatus(repo, "main", "-task")).rejects.toThrow(/invalid ref/i);
  });
});

describe("checkBranchRebaseStatus without side effects", () => {
  // A commit can leave git's background maintenance running, whose lock file comes and goes on its own.
  const objects = (repo: string) => fs.readdirSync(path.join(repo, ".git", "objects"), { recursive: true, encoding: "utf8" })
    .filter((name) => !name.endsWith(".lock")).sort();

  it.each(["behind_clean", "conflict"] as const)("adds no objects to the repository (%s)", async (expected) => {
    const repo = repoWithBranch({ "shared.txt": "line 1\nline 2\nline 3\nline 4\nline 5\n" });
    commitOn(repo, "task", "shared.txt", "task\nline 2\nline 3\nline 4\nline 5\n");
    commit(repo, "shared.txt", expected === "conflict" ? "main\nline 2\nline 3\nline 4\nline 5\n" : "line 1\nline 2\nline 3\nline 4\nmain\n");
    const before = objects(repo);

    expect((await checkBranchRebaseStatus(repo, "main", "task")).status).toBe(expected);

    expect(objects(repo)).toEqual(before);
  });

  it("never runs a custom merge driver", async () => {
    const repo = repoWithBranch({ "shared.txt": "line\n", ".gitattributes": "shared.txt merge=custom.driver\n" });
    const marker = path.join(repo, ".git", "driver-ran").replace(/\\/g, "/");
    git(repo, "config", "merge.custom.driver.driver", `echo ran > "${marker}"`);
    commitOn(repo, "task", "shared.txt", "task\n");
    commit(repo, "shared.txt", "main\n");

    expect(await checkBranchRebaseStatus(repo, "main", "task")).toMatchObject({ status: "conflict", conflictingFiles: ["shared.txt"] });

    expect(fs.existsSync(marker)).toBe(false);
  });
});
