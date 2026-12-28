import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupGithubPublishEnv, initGithubPublishEnv, orchestrator, root, setup, worktreeManager
} from "./github-publish.test.setup.js";

beforeEach(initGithubPublishEnv);
afterEach(cleanupGithubPublishEnv);

describe("publishing a task whose checks already passed", () => {
  const verified = async () => {
    const task = await setup();
    await orchestrator.runManualVerify(task.id);
    return { ...task, checkouts: vi.spyOn(worktreeManager, "addCheckout") };
  };

  it("does not run them again", async () => {
    const { publish, checkouts } = await verified();
    expect((await publish()).status).toBe(200);
    expect(checkouts).not.toHaveBeenCalled();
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
