import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, manager, git, read, head, commitMain, hook, repoWithWorktree, initTempRepo } from "./worktree-manager.test.setup.js";

afterEach(cleanup);

const FILE = ["-c", "protocol.file.allow=always"];

/** A task worktree with a submodule that is initialised there, at a path with a space. */
async function withSubmodule(rel = "vendor/a parser") {
  const library = initTempRepo();
  const { repo, wt } = await repoWithWorktree();
  git(wt, ...FILE, "submodule", "add", "-q", library, rel);
  git(wt, "commit", "-qm", "submodule");
  return { repo, wt, dir: `${wt}-check`, rel };
}

describe("addCheckout", () => {
  it("sets up a submodule whose path has a space", async () => {
    const { wt, dir, rel } = await withSubmodule();
    await manager.addCheckout(wt, dir, head(wt));
    expect(read(dir, `${rel}/README.md`).trim()).toBe("initial");
    await manager.removeCheckout(dir);
  });

  it("reuses a submodule that a post-checkout hook has already set up", async () => {
    const { repo, wt, dir, rel } = await withSubmodule();
    hook(repo, "post-checkout", "git -c protocol.file.allow=always submodule update --init -q");
    await manager.addCheckout(wt, dir, head(wt));
    expect(read(dir, `${rel}/README.md`).trim()).toBe("initial");
    await manager.removeCheckout(dir);
  });

  it("refuses a submodule that a hook left at another commit", async () => {
    const { repo, wt, dir, rel } = await withSubmodule();
    hook(repo, "post-checkout", "git -c protocol.file.allow=always submodule update --init -q\n" +
      `git -C '${rel}' -c user.name=T -c user.email=t@example.com -c commit.gpgsign=false commit -q --allow-empty -m moved`);
    await expect(manager.addCheckout(wt, dir, head(wt))).rejects.toThrow(rel);
    await manager.removeCheckout(dir);
  });

  it("refuses a submodule that a hook edited without committing", async () => {
    const { repo, wt, dir, rel } = await withSubmodule();
    hook(repo, "post-checkout", "git -c protocol.file.allow=always submodule update --init -q\n" + `echo patched > '${rel}/README.md'`);
    await expect(manager.addCheckout(wt, dir, head(wt))).rejects.toThrow(rel);
    await manager.removeCheckout(dir);
  });

  it("leaves a submodule empty that the task's folder has not initialised", async () => {
    const { wt, dir, rel } = await withSubmodule();
    git(wt, "submodule", "deinit", "-q", "-f", "--all");
    await manager.addCheckout(wt, dir, head(wt));
    expect(fs.readdirSync(path.join(dir, rel))).toEqual([]);
    await manager.removeCheckout(dir);
  });

  it("does not need the listing of all files, which may be larger than git's output is allowed to be", async () => {
    const { wt, dir, rel } = await withSubmodule();
    // 11 MB of tree listing: one blob under 50,000 long names.
    const blob = git(wt, "rev-parse", "HEAD:README.md").trim();
    const entries = Array.from({ length: 50_000 }, (_, i) => `100644 ${blob}\t${"n".repeat(180)}${i}`).join("\n");
    execFileSync("git", ["update-index", "--index-info"], { cwd: wt, input: `${entries}\n` });
    git(wt, "commit", "-qm", "many");
    // The new checkout takes this over and does not write the 50,000 files, which takes minutes on Windows.
    git(wt, "sparse-checkout", "set", "--no-cone", "/*", "!/n*");
    await manager.addCheckout(wt, dir, head(wt));
    expect(read(dir, `${rel}/README.md`).trim()).toBe("initial");
    expect(fs.readdirSync(dir).length).toBeLessThan(10);
    await manager.removeCheckout(dir);
  }, 120_000);

  it("sets up a checkout of a project without .gitmodules", async () => {
    const { repo, wt } = await repoWithWorktree();
    commitMain(repo, "a.txt", "a\n");
    await manager.addCheckout(wt, `${wt}-check`, head(repo));
    expect(read(`${wt}-check`, "a.txt").trim()).toBe("a");
    await manager.removeCheckout(`${wt}-check`);
  });
});
