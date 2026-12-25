import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureWorktreeSnapshot, deleteCheckpointRefs, verifyCommitExists } from "./checkpoint-snapshot.js";
import { tmpDirs, cleanup, git, write, head, repoWithWorktree } from "./worktree-manager.test.setup.js";

afterEach(() => {
  vi.unstubAllEnvs();
  cleanup();
});

const REF = "refs/acp/checkpoints/t1/c1";
const none = () => false;

const files = (dir: string, rev: string) => git(dir, "ls-tree", "-r", "-z", "--name-only", rev).split("\0").filter(Boolean);
const show = (dir: string, rev: string, rel: string) => git(dir, "cat-file", "blob", `${rev}:${rel}`);
const entry = (dir: string, rev: string, rel: string) => git(dir, "ls-tree", "-z", rev, "--", rel);
/** Whether the file's current content is in the object database. */
const stored = (dir: string, rel: string) => {
  const id = git(dir, "hash-object", "--no-filters", rel).trim();
  try {
    git(dir, "cat-file", "-e", id);
    return true;
  } catch {
    return false;
  }
};
const mkdir = (dir: string, rel: string) => fs.mkdirSync(path.join(dir, rel), { recursive: true });
function outsideDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-outside-"));
  tmpDirs.push(dir);
  return dir;
}
const commit = (dir: string, ...rels: string[]) => {
  git(dir, "add", "--force", "--", ...rels);
  git(dir, "commit", "-m", "work");
};

describe("captureWorktreeSnapshot", () => {
  it("includes modified and untracked files, without deleted ones", async () => {
    const { wt } = await repoWithWorktree();
    write(wt, "gone.txt", "gone\n");
    write(wt, "unstaged.txt", "unstaged\n");
    commit(wt, "gone.txt", "unstaged.txt");
    write(wt, "README.md", "changed\n");
    fs.rmSync(path.join(wt, "gone.txt"));
    git(wt, "rm", "--cached", "--quiet", "unstaged.txt");
    fs.rmSync(path.join(wt, "unstaged.txt"));
    mkdir(wt, "src dir");
    write(wt, "src dir/yeni şğ [1].txt", "new\n");

    const snapshot = await captureWorktreeSnapshot(wt, REF, none);

    expect(files(wt, snapshot.commitSha).sort()).toEqual(["README.md", "src dir/yeni şğ [1].txt"]);
    expect(show(wt, snapshot.commitSha, "README.md")).toBe("changed\n");
    expect(show(wt, snapshot.commitSha, "src dir/yeni şğ [1].txt")).toBe("new\n");
    expect(head(wt, REF)).toBe(snapshot.commitSha);
    expect(head(wt, `${REF}^{tree}`)).toBe(snapshot.treeSha);
    expect(head(wt, `${REF}^`)).toBe(head(wt));
  });

  it("never stores an excluded file or a link", async () => {
    const { wt } = await repoWithWorktree();
    const outside = outsideDir();
    write(outside, "secret.txt", "outside secret\n");
    fs.symlinkSync(outside, path.join(wt, "linked"), "junction");
    write(wt, ".env", "TOKEN=very-secret\n");
    mkdir(wt, "config");
    write(wt, "config/.env", "TOKEN=nested-secret\n");
    write(wt, "kept.txt", "kept\n");
    const seen: string[] = [];

    const snapshot = await captureWorktreeSnapshot(wt, REF, (rel) => {
      seen.push(rel);
      return path.posix.basename(rel) === ".env";
    });

    expect(files(wt, snapshot.commitSha).sort()).toEqual(["README.md", "kept.txt"]);
    expect(seen).toContain("config/.env");
    expect(stored(wt, ".env")).toBe(false);
    expect(stored(wt, "config/.env")).toBe(false);
    expect(stored(wt, "linked/secret.txt")).toBe(false);
  });

  it("leaves a nested repository out", async () => {
    const { wt } = await repoWithWorktree();
    mkdir(wt, "nested");
    git(path.join(wt, "nested"), "init", "--quiet");
    write(wt, "nested/inner.txt", "inner\n");

    const snapshot = await captureWorktreeSnapshot(wt, REF, none);

    expect(files(wt, snapshot.commitSha)).toEqual(["README.md"]);
  });

  it("keeps the HEAD version of an excluded tracked file", async () => {
    const { wt } = await repoWithWorktree();
    write(wt, ".env", "TOKEN=committed\n");
    mkdir(wt, "dir");
    write(wt, "dir/file.txt", "committed\n");
    const gitlink = head(wt);
    git(wt, "update-index", "--add", "--cacheinfo", `160000,${gitlink},module`);
    mkdir(wt, "module");
    commit(wt, ".env", "dir/file.txt");
    const before = head(wt);
    write(wt, ".env", "TOKEN=local-secret\n");
    // A committed directory that was replaced by a link to somewhere else.
    const outside = outsideDir();
    write(outside, "file.txt", "outside secret\n");
    fs.rmSync(path.join(wt, "dir"), { recursive: true });
    fs.symlinkSync(outside, path.join(wt, "dir"), "junction");

    const snapshot = await captureWorktreeSnapshot(wt, REF, (rel) => rel === ".env");

    for (const rel of [".env", "dir/file.txt", "module"]) {
      expect(entry(wt, snapshot.commitSha, rel)).toBe(entry(wt, before, rel));
    }
    expect(stored(wt, ".env")).toBe(false);
    expect(stored(wt, "dir/file.txt")).toBe(false);
  });

  it("keeps the modes and links that Windows cannot express on disk", async () => {
    const { wt } = await repoWithWorktree();
    write(wt, "run.sh", "#!/bin/sh\n");
    const target = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: wt, input: "README.md", encoding: "utf8" }).trim();
    git(wt, "add", "run.sh");
    git(wt, "update-index", "--chmod=+x", "run.sh");
    git(wt, "update-index", "--add", "--cacheinfo", `120000,${target},alias`);
    git(wt, "commit", "-m", "modes");
    git(wt, "config", "core.filemode", "false");
    git(wt, "config", "core.symlinks", "false");
    write(wt, "alias", "README.md");
    write(wt, "run.sh", "#!/bin/sh\necho changed\n");

    const snapshot = await captureWorktreeSnapshot(wt, REF, none);

    expect(entry(wt, snapshot.commitSha, "run.sh")).toMatch(/^100755 /);
    expect(entry(wt, snapshot.commitSha, "alias")).toBe(entry(wt, "HEAD", "alias"));
  });

  it("converts line endings the way git add does", async () => {
    const { wt } = await repoWithWorktree();
    write(wt, "crlf.txt", "a\r\nb\r\n");
    commit(wt, "crlf.txt");
    git(wt, "config", "core.autocrlf", "true");
    git(wt, "config", "core.safecrlf", "true");
    write(wt, "README.md", "one\r\ntwo\r\n");
    write(wt, "lf.txt", "lf\n");

    const snapshot = await captureWorktreeSnapshot(wt, REF, none);

    expect(show(wt, snapshot.commitSha, "README.md")).toBe("one\ntwo\n");
    expect(show(wt, snapshot.commitSha, "lf.txt")).toBe("lf\n");
    // Committed with CRLF: it must not show up as changed.
    expect(entry(wt, snapshot.commitSha, "crlf.txt")).toBe(entry(wt, "HEAD", "crlf.txt"));
  });

  it("takes the files of an unresolved merge once", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(repo, "README.md", "main\n");
    commit(repo, "README.md");
    write(wt, "README.md", "task\n");
    commit(wt, "README.md");
    expect(() => git(wt, "merge", "main")).toThrow();

    const snapshot = await captureWorktreeSnapshot(wt, REF, none);

    expect(files(wt, snapshot.commitSha)).toEqual(["README.md"]);
    expect(show(wt, snapshot.commitSha, "README.md")).toContain("<<<<<<<");
    expect(git(wt, "diff", "--name-only", "--diff-filter=U").trim()).toBe("README.md");
  });

  it("leaves status, index and HEAD untouched", async () => {
    const { wt } = await repoWithWorktree();
    write(wt, "staged.txt", "staged\n");
    git(wt, "add", "staged.txt");
    write(wt, "README.md", "changed\n");
    write(wt, "new.txt", "new\n");
    const status = () => git(wt, "status", "--porcelain");
    const index = () => fs.readFileSync(path.resolve(wt, git(wt, "rev-parse", "--git-path", "index").trim()));
    const statusBefore = status();
    const indexBefore = index();
    const headBefore = [head(wt), git(wt, "symbolic-ref", "HEAD")];

    await captureWorktreeSnapshot(wt, REF, none);

    expect(index().equals(indexBefore)).toBe(true);
    expect(status()).toBe(statusBefore);
    expect([head(wt), git(wt, "symbolic-ref", "HEAD")]).toEqual(headBefore);
  });

  it("removes its temporary index, also on failure", async () => {
    const { wt } = await repoWithWorktree();
    const tmp = outsideDir();
    const names = ["TMPDIR", "TEMP", "TMP"];
    const saved = names.map((name) => [name, process.env[name]] as const);
    for (const name of names) process.env[name] = tmp;
    try {
      write(wt, "new.txt", "new\n");
      await captureWorktreeSnapshot(wt, REF, none);
      expect(fs.readdirSync(tmp)).toEqual([]);

      git(wt, "config", "filter.broken.clean", "exit 1");
      git(wt, "config", "filter.broken.required", "true");
      write(wt, ".gitattributes", "*.txt filter=broken\n");
      await expect(captureWorktreeSnapshot(wt, "refs/acp/checkpoints/t1/c2", none)).rejects.toThrow(/git/);
      expect(fs.readdirSync(tmp)).toEqual([]);
      expect(() => head(wt, "refs/acp/checkpoints/t1/c2")).toThrow();
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("needs no git identity of the user", async () => {
    const { wt } = await repoWithWorktree();
    git(wt, "config", "--unset", "user.name");
    git(wt, "config", "--unset", "user.email");
    git(wt, "config", "user.useConfigOnly", "true");

    const snapshot = await captureWorktreeSnapshot(wt, REF, none);

    expect(git(wt, "log", "-1", "--format=%an <%ae>", snapshot.commitSha).trim()).toBe("ACP <acp@localhost>");
  });

  it("refuses a ref outside the checkpoints", async () => {
    const { wt } = await repoWithWorktree();
    const main = head(wt, "refs/heads/main");
    for (const ref of ["refs/heads/main", "main", "refs/acp/checkpoints/../../heads/main"]) {
      await expect(captureWorktreeSnapshot(wt, ref, none)).rejects.toThrow();
    }
    expect(head(wt, "refs/heads/main")).toBe(main);
  });
});

describe("captureWorktreeSnapshot time limit", () => {
  it("gives up on a filter that hangs", async () => {
    const { wt } = await repoWithWorktree();
    const script = path.join(outsideDir(), "slow.cjs");
    fs.writeFileSync(script, "setTimeout(() => {}, 8000);\n");
    write(wt, ".gitattributes", "*.slow filter=slow\n");
    git(wt, "config", "filter.slow.clean", `"${process.execPath.replace(/\\/g, "/")}" "${script.replace(/\\/g, "/")}"`);
    write(wt, "a.slow", "a\n");
    // Its own temporary folder: tests running beside this one make and remove "acp-checkpoint-" folders too.
    const tmp = outsideDir();
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, tmp);
    const started = Date.now();

    await expect(captureWorktreeSnapshot(wt, REF, none, { timeoutMs: 1000 })).rejects.toThrow(/timed out/);

    expect(Date.now() - started).toBeLessThan(15_000);
    expect(git(wt, "for-each-ref", REF)).toBe("");
    expect(fs.readdirSync(tmp).filter((name) => name.startsWith("acp-checkpoint-"))).toEqual([]);
  }, 30_000);
});

describe("removing the temporary folder", () => {
  it("retries a folder Windows still calls not empty", async () => {
    const { wt } = await repoWithWorktree();
    const tmp = outsideDir();
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, tmp);
    vi.spyOn(fs, "rmSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY" });
    });
    await captureWorktreeSnapshot(wt, REF, none);
    vi.restoreAllMocks();
    expect(fs.readdirSync(tmp)).toEqual([]);
  });
});

describe("verifyCommitExists", () => {
  it("verifies commits", async () => {
    const { repo } = await repoWithWorktree();
    expect(await verifyCommitExists(repo, head(repo))).toBe(true);
    expect(await verifyCommitExists(repo, "0123456789012345678901234567890123456789")).toBe(false);
    expect(await verifyCommitExists(repo, head(repo, "HEAD:README.md"))).toBe(false);
    expect(await verifyCommitExists(repo, "HEAD")).toBe(false);
  });

  it("fails rather than answer outside a repository", async () => {
    await expect(verifyCommitExists(outsideDir(), "0123456789012345678901234567890123456789")).rejects.toThrow();
  });
});

describe("deleteCheckpointRefs", () => {
  it("deletes only the refs under the prefix", async () => {
    const { repo } = await repoWithWorktree();
    const refs = ["t1/a", "t1/b", "t10/a"].map((name) => `refs/acp/checkpoints/${name}`);
    for (const ref of refs) git(repo, "update-ref", ref, head(repo));
    const list = () => git(repo, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean);
    const branches = list().filter((ref) => ref.startsWith("refs/heads/"));

    for (const prefix of ["refs/heads/", "refs/acp/checkpoints/*", "refs/acp/checkpoints/"]) {
      await expect(deleteCheckpointRefs(repo, prefix)).rejects.toThrow(/checkpoint/i);
    }
    expect(await deleteCheckpointRefs(repo, "refs/acp/checkpoints/t1")).toBe(2);
    expect(list()).toEqual([refs[2], ...branches]);
    expect(await deleteCheckpointRefs(repo, "refs/acp/checkpoints/t1")).toBe(0);
    expect(await deleteCheckpointRefs(repo, "refs/acp/checkpoints/t10/")).toBe(1);
  });
});

describe("captureWorktreeSnapshot on a large folder", () => {
  it("lets other work run while it looks at the files", async () => {
    const { wt } = await repoWithWorktree();
    for (let i = 0; i < 600; i++) write(wt, `f${i}.txt`, "x\n");
    let ran = false;
    let seen = false;
    let calls = 0;

    await captureWorktreeSnapshot(wt, REF, () => {
      if (calls++ === 0) setImmediate(() => { ran = true; });
      seen ||= ran;
      return false;
    });

    expect(seen).toBe(true);
  });
});
