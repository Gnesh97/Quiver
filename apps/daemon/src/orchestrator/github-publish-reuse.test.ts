import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupGithubPublishEnv, git, initGithubPublishEnv, orchestrator, root, setup, worktreeManager
} from "./github-publish.test.setup.js";

beforeEach(initGithubPublishEnv);
afterEach(cleanupGithubPublishEnv);

describe("publishing a task whose checks already passed", () => {
  const verified = async (options?: Parameters<typeof setup>[0]) => {
    const task = await setup(options);
    await orchestrator.runManualVerify(task.id);
    return { ...task, checkouts: vi.spyOn(worktreeManager, "addCheckout") };
  };

  it("does not run them again", async () => {
    const { publish, checkouts } = await verified();
    expect((await publish()).status).toBe(200);
    expect(checkouts).not.toHaveBeenCalled();
  });

  const prepare = { prepareCommands: [{ command: process.execPath,
    args: ["-e", "process.exit(require('fs').existsSync('broken-setup') ? 1 : 0)"] }] };

  it("still sets up a fresh checkout, without running the checks in it", async () => {
    // The checks only pass on a file that is in no commit, so running them again would fail.
    const { publish, checkouts } = await verified({ bootstrap: prepare,
      files: { needs: "", ".gitignore": "snapshot.txt\n", "snapshot.txt": "snap\n" } });
    expect((await publish()).status).toBe(200);
    expect(checkouts).toHaveBeenCalledOnce();
  });

  it("sends nothing when the task broke the setup", async () => {
    const { publish } = await verified({ bootstrap: prepare, files: { "broken-setup": "" } });
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("could not be set up");
  });

  it("runs them when the checks saw edits inside a submodule", async () => {
    const { id, publish, worktreePath } = await setup({ submodule: true });
    fs.writeFileSync(path.join(worktreePath, "vendor/parser/snapshot.txt"), "edited\n");
    await orchestrator.runManualVerify(id);
    git(path.join(worktreePath, "vendor/parser"), "checkout", "--", ".");
    const checkouts = vi.spyOn(worktreeManager, "addCheckout");
    expect((await publish()).status).toBe(200);
    expect(checkouts).toHaveBeenCalledOnce();
  });

  it("runs them when a file changed since", async () => {
    const { publish, checkouts, worktreePath } = await verified();
    fs.writeFileSync(path.join(worktreePath, "feature.txt"), "newer\n");
    expect((await publish()).status).toBe(200);
    expect(checkouts).toHaveBeenCalledOnce();
  });

  it("runs them when .acp.yaml changed since", async () => {
    const { publish, checkouts } = await verified();
    const file = path.join(root, ".acp.yaml");
    const config = JSON.parse(fs.readFileSync(file, "utf8")) as { env: { denyPaths: string[] } };
    config.env.denyPaths = ["secret.txt"];
    fs.writeFileSync(file, JSON.stringify(config));
    expect((await publish()).status).toBe(200);
    expect(checkouts).toHaveBeenCalledOnce();
  });
});
