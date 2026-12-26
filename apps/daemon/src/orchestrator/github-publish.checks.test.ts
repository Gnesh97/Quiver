import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTaskEnv } from "@acp/core";
import {
  cleanupGithubPublishEnv, creates, dir, git, initGithubPublishEnv, orchestrator,
  remoteHead, repo, root, setup, worktreeManager
} from "./github-publish.test.setup.js";

beforeEach(initGithubPublishEnv);
afterEach(cleanupGithubPublishEnv);

describe("publishing a task: check isolation", () => {
  it("tests an update without what earlier checks wrote", async () => {
    const { branch, publish, worktreePath } = await setup({ files: { generates: "", needs: "" } });
    expect((await publish()).status).toBe(200);
    const published = remoteHead(branch);
    expect(fs.existsSync(path.join(worktreePath, "snapshot.txt"))).toBe(false);
    fs.rmSync(path.join(worktreePath, "generates"));
    expect((await publish()).body.error).toContain("test failed");
    expect(remoteHead(branch)).toBe(published);
  });

  it("leaves nothing of the checks in the way of a later merge of main", async () => {
    const { publish, worktreePath } = await setup({ files: { generates: "" } });
    expect((await publish()).status).toBe(200);
    fs.writeFileSync(path.join(root, "snapshot.txt"), "snap\n");
    git(root, "add", "snapshot.txt");
    git(root, "commit", "-qm", "snapshot");
    expect(await worktreeManager.mergeBase(worktreePath, "main")).toEqual({ ok: true });
  });

  it("sets up a throwaway checkout for the checks and removes it without following its links", async () => {
    const prepare = [{ command: process.execPath, args: ["-e", "require('fs').writeFileSync('prepared', '')"] }];
    const { publish, worktreePath } = await setup({ files: { setup: "", broken: "" }, bootstrap: { link: ["shared"], prepareCommands: prepare } });
    fs.mkdirSync(path.join(root, "shared"));
    fs.writeFileSync(path.join(root, "shared", "keep.txt"), "keep\n");
    fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "shared\nprepared\n");
    const gone = () => {
      const checkout = fs.readFileSync(path.join(dir, "data", "seen"), "utf8");
      expect(path.resolve(checkout)).not.toBe(path.resolve(worktreePath));
      expect(fs.existsSync(checkout)).toBe(false);
      expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
      expect(fs.readFileSync(path.join(root, "shared", "keep.txt"), "utf8")).toBe("keep\n");
    };
    expect((await publish()).body.error).toContain("test failed");
    gone();
    fs.rmSync(path.join(worktreePath, "broken"));
    expect((await publish()).status).toBe(200);
    gone();
  });

  it("removes what a stopped service left of its checks, and nothing that only has a similar name", async () => {
    const { id, worktreePath } = await setup();
    const left = path.join(dir, "data", "checks", `${id}-check-0000abcd`);
    const db = path.join(dir, "data", "tmp", path.basename(left), "test.db");
    fs.mkdirSync(path.dirname(db), { recursive: true });
    fs.writeFileSync(db, "");
    await worktreeManager.addCheckout(worktreePath, left, "HEAD");
    const own = `${worktreePath}.check`;
    await worktreeManager.addCheckout(worktreePath, own, "HEAD");
    fs.writeFileSync(path.join(own, "unsaved.txt"), "mine\n");
    await orchestrator.retryPendingRemovals();
    expect(fs.existsSync(left)).toBe(false);
    expect(fs.existsSync(path.dirname(db))).toBe(false);
    expect(fs.existsSync(path.join(own, "unsaved.txt"))).toBe(true);
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  it("removes a test database of checks that has no checkout, and no task's own", async () => {
    const { id } = await setup();
    const tmp = (name: string) => path.join(dir, "data", "tmp", name);
    const names = [`${id}-check-0000abcd`, id, `${id}-check-mine`];
    for (const name of names) fs.mkdirSync(tmp(name), { recursive: true });
    await orchestrator.retryPendingRemovals();
    expect(names.map((name) => fs.existsSync(tmp(name)))).toEqual([false, true, true]);
  });

  it("starts although the folder of the checks cannot be listed", async () => {
    await setup();
    const checks = orchestrator.checkDir("");
    fs.mkdirSync(checks, { recursive: true });
    const readdir = fs.readdirSync;
    const spy = vi.spyOn(fs, "readdirSync").mockImplementation(((target: string, options: never) => {
      if (path.resolve(target) === path.resolve(checks)) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return readdir(target, options);
    }) as typeof fs.readdirSync);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(orchestrator.retryPendingRemovals()).resolves.toBeUndefined();
      expect(logged).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      logged.mockRestore();
    }
  });

  it("leaves a checkout of the user next to the task's folder alone", async () => {
    const { publish, worktreePath } = await setup();
    const own = `${worktreePath}.check`;
    await worktreeManager.addCheckout(worktreePath, own, "HEAD");
    fs.writeFileSync(path.join(own, "unsaved.txt"), "mine\n");
    expect((await publish()).status).toBe(200);
    expect(fs.readFileSync(path.join(own, "unsaved.txt"), "utf8")).toBe("mine\n");
  });

  it("gives the checks a test database, ports and a task id of their own", async () => {
    const reset = "const e = process.env; require('fs').writeFileSync(e.ACP_TEST_DB, 'reset'); " +
      "require('fs').writeFileSync('../../used', JSON.stringify([e.ACP_TEST_DB, e.ACP_PORT, e.ACP_TASK_ID]))";
    const { id, publish } = await setup({ bootstrap: { prepareCommands: [{ command: process.execPath, args: ["-e", reset] }] } });
    repo.setTaskPortBase(id, 42000);
    const own = buildTaskEnv({ taskId: id, portBase: 42000, dataDir: path.join(dir, "data") }).ACP_TEST_DB!;
    fs.writeFileSync(own, "cases");
    expect((await publish()).status).toBe(200);
    const [db, port, taskId] = JSON.parse(fs.readFileSync(path.join(dir, "data", "used"), "utf8")) as string[];
    expect(fs.readFileSync(own, "utf8")).toBe("cases");
    expect(port).not.toBe("42000");
    expect(taskId).not.toBe(id);
    expect(fs.existsSync(path.dirname(db!))).toBe(false);
    expect(fs.readdirSync(path.join(dir, "data", "checks"))).toEqual([]);
  });

  it("gives the checks the submodules the task's folder has, without their remote", async () => {
    const { publish, worktreePath } = await setup({ files: { needs: "" }, submodule: true });
    expect(fs.existsSync(path.join(worktreePath, "vendor", "parser", "snapshot.txt"))).toBe(true);
    expect((await publish()).status).toBe(200);
  });

  it("uses the workspace's main branch when it is not called main", async () => {
    const { publish } = await setup({ mainBranch: "trunk" });
    expect((await publish()).status).toBe(200);
    const [create] = creates();
    expect(create!.args[create!.args.indexOf("--base") + 1]).toBe("trunk");
  });
});
