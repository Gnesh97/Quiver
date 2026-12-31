import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAcpConfig, WorktreeBootstrapManager } from "@acp/core";
import { CheckpointStore } from "../db/checkpoint-store.js";
import { Checkpoints } from "./checkpoints.js";
import {
  answer, bare, cleanupGithubPublishEnv, creates, db, dir, git, initGithubPublishEnv, orchestrator,
  PR_URL, remoteHead, repo, root, scenarioNow, setup, worktreeManager
} from "./github-publish.test.setup.js";
import { RebaseWatcher } from "./rebase-watcher.js";

beforeEach(initGithubPublishEnv);
afterEach(cleanupGithubPublishEnv);

async function importedTask() {
  const task = await setup();
  const initial = remoteHead("main");
  task.commit("existing.txt", "original pull request");
  const head = git(task.worktreePath, "rev-parse", "HEAD");
  git(bare, "fetch", "-q", root, head + ":refs/heads/fix");
  db.prepare("UPDATE tasks SET pr_number = 5, pr_url = ?, pr_head_branch = 'fix', pr_head_oid = ? WHERE id = ?")
    .run(PR_URL, head, task.id);
  answer({ prs: [{ number: 5, url: PR_URL, head: "fix" }] });
  return { ...task, initial, head };
}

describe("publishing a task as a draft pull request", () => {
  it("updates an imported task from the remote base even when local main diverged", async () => {
    const { id, worktreePath, publish, initial } = await importedTask();
    const remote = git(bare, "-c", "user.name=T", "-c", "user.email=t@example.invalid",
      "commit-tree", "main^{tree}", "-p", initial, "-m", "remote update");
    git(bare, "update-ref", "refs/heads/main", remote);
    fs.writeFileSync(path.join(root, "local.txt"), "local only\n");
    git(root, "add", "local.txt");
    git(root, "commit", "-qm", "local main");
    const watcher = new RebaseWatcher({ repo, orchestrator, worktreeManager,
      checkpoints: new Checkpoints({ store: new CheckpointStore(db) }), onBroadcast: () => {} });
    expect((await watcher.updateFromMain(id)).result).toBe("updated");
    expect(fs.existsSync(path.join(worktreePath, "local.txt"))).toBe(false);
    expect(git(worktreePath, "merge-base", remote, "HEAD")).toBe(remote);
    expect((await publish()).status).toBe(200);
  });

  it("refuses an imported task that already merged local-only main commits", async () => {
    const { worktreePath, publish, head } = await importedTask();
    git(root, "commit", "-qm", "local-only main commit", "--allow-empty");
    git(worktreePath, "merge", "-qm", "merge local main", "main");
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("local main");
    expect(remoteHead("fix")).toBe(head);
  });

  it.each(["before publishing", "during publishing"])("refuses a PR rewind %s", async (when) => {
    const { publish, initial } = await importedTask();
    const rewind = () => git(bare, "update-ref", "refs/heads/fix", initial);
    if (when === "before publishing") {
      rewind();
    } else {
      const push = worktreeManager.push.bind(worktreeManager);
      vi.spyOn(worktreeManager, "push").mockImplementationOnce((...args) => {
        rewind();
        return push(...args);
      });
    }
    expect((await publish()).status).toBe(409);
    expect(remoteHead("fix")).toBe(initial);
  });

  it("uses the last published head for subsequent updates and keeps the original baseline", async () => {
    const { id, publish, commit, head } = await importedTask();
    expect((await publish()).status).toBe(200);
    const first = remoteHead("fix");
    const unchanged = await publish();
    expect(unchanged).toMatchObject({ status: 409, body: { error: "This task has no changes to publish." } });
    commit("follow-up.txt", "follow-up");
    expect((await publish()).status).toBe(200);
    expect(git(bare, "show", "fix:follow-up.txt")).toBe("x");
    expect(repo.getTask(id)?.prHeadOid).toBe(head);
    git(bare, "update-ref", "refs/heads/fix", first);
    commit("another.txt", "another follow-up");
    expect((await publish()).status).toBe(409);
    expect(remoteHead("fix")).toBe(first);
  });

  it("updates the original pull request and skips files already in its history", async () => {
    const { id, worktreePath, publish } = await setup();
    fs.writeFileSync(path.join(worktreePath, ".env"), "ghp_" + "a".repeat(30));
    git(worktreePath, "add", "-f", ".env");
    git(worktreePath, "commit", "-qm", "existing PR file");
    const head = git(worktreePath, "rev-parse", "HEAD");
    git(bare, "fetch", "-q", root, head + ":refs/heads/fix");
    db.prepare("UPDATE tasks SET pr_number = 5, pr_url = ?, pr_head_branch = 'fix', pr_head_oid = ? WHERE id = ?")
      .run(PR_URL, head, id);
    answer({ prs: [{ number: 5, url: PR_URL, head: "fix" }] });
    expect(await publish()).toMatchObject({ status: 200, body: { created: false, url: PR_URL } });
    expect(remoteHead("fix")).toBe(git(worktreePath, "rev-parse", "HEAD"));
    expect(git(bare, "show", "fix:feature.txt")).toBe("new");
    expect(creates()).toEqual([]);
  });

  it("pushes the work and opens a draft", async () => {
    const { id, branch, publish, worktreePath } = await setup();
    const res = await publish();
    expect(res).toMatchObject({ status: 200, body: { url: PR_URL, created: true, task: { prNumber: 5, status: "ready_to_merge" } } });
    expect(remoteHead(branch)).toBe(git(worktreePath, "rev-parse", "HEAD"));
    expect(git(bare, "show", `${branch}:feature.txt`)).toBe("new");
    expect(remoteHead("main")).toBe(git(root, "rev-parse", "main"));
    const [create] = creates();
    expect(create!.args).toEqual(["pr", "create", "--repo", "github.com/acme/app", "--draft", "--base", "main", "--head", branch,
      "--title", "#12 Crash on start", "--body-file", "-"]);
    expect(create!.stdin).toContain("Looks fine.");
    expect(create!.stdin).toContain("| Passed |");
    expect(create!.stdin).toContain("Closes #12");
    expect(create!.stdin).not.toContain(dir);
    expect(repo.getTask(id)).toMatchObject({ prNumber: 5, prUrl: PR_URL, status: "ready_to_merge" });
    expect(repo.listEventsByTask(id).map((event) => event.type)).toContain("task.pr_opened");
  });

  it("only refers to the issue from one task of a larger spec", async () => {
    const { id, workspace, publish } = await setup();
    const spec = repo.createArtifact({ workspaceId: workspace.id, taskId: null, runId: null, kind: "spec", title: "Spec",
      payload: { plan: { nodes: [{ key: "api" }, { key: "ui" }] } } });
    db.prepare("UPDATE tasks SET spec_artifact_id = ? WHERE id = ?").run(spec.id, id);
    expect((await publish()).status).toBe(200);
    expect(creates()[0]!.stdin).toContain("Part of #12");
    expect(creates()[0]!.stdin).not.toContain("Closes #12");
  });

  it("does not take a pull request of the branch into another base for its own", async () => {
    const { branch, publish } = await setup();
    answer({ prs: [{ number: 3, url: "https://github.com/acme/app/pull/3", head: branch, base: "release" }] });
    expect(await publish()).toMatchObject({ status: 200, body: { created: true } });
  });

  it("never sends a bootstrap copy, also once the project no longer copies it", async () => {
    const { worktreePath, branch, publish } = await setup();
    fs.writeFileSync(path.join(root, "local.cfg"), "private\n");
    const config = loadAcpConfig(root)!;
    await new WorktreeBootstrapManager().apply({ repoPath: root, worktreePath,
      config: { ...config, bootstrap: { ...config.bootstrap, copy: ["local.cfg"] } } });
    expect(fs.existsSync(path.join(worktreePath, "local.cfg"))).toBe(true);
    expect((await publish()).status).toBe(200);
    expect(git(bare, "ls-tree", "-r", "--name-only", branch)).not.toContain("local.cfg");
  });

  it("finds a secret below a file name git quotes", async () => {
    if (process.platform === "win32") return; // Windows has no such file names.
    const { publish, worktreePath } = await setup();
    fs.writeFileSync(path.join(worktreePath, 'release "draft".txt'), `ghp_${"a".repeat(30)}\n`);
    git(worktreePath, "add", "-A");
    git(worktreePath, "commit", "-qm", "draft");
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("A secret: release");
  });

  it("refuses while main has unpushed commits", async () => {
    const { branch, publish } = await setup();
    git(root, "commit", "-qm", "local only", "--allow-empty");
    const res = await publish();
    expect(res).toMatchObject({ status: 409, body: { error: "Your main branch has commits that are not on GitHub. Push them first." } });
    expect(remoteHead(branch)).toBe("");
    expect(creates()).toEqual([]);
  });

  it("refuses a denied file that sits in an earlier commit", async () => {
    const { branch, publish, commit, worktreePath } = await setup();
    commit(".env", "add env");
    git(worktreePath, "rm", "-q", "--", ".env");
    git(worktreePath, "commit", "-qm", "remove env");
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain(".env");
    expect(remoteHead(branch)).toBe("");
  });

  it("finds a denied file whose name has spaces and Turkish letters", async () => {
    const { publish, commit, worktreePath, branch } = await setup({ denyPaths: ["**/gizli dosya ğüşİ.txt"] });
    commit("gizli dosya ğüşİ.txt", "add");
    expect(await worktreeManager.pathsInCommits(worktreePath, "refs/remotes/origin/main", "HEAD")).toContain("gizli dosya ğüşİ.txt");
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("gizli dosya ğüşİ.txt");
    expect(remoteHead(branch)).toBe("");
  });

  it("does not push when a check fails", async () => {
    const { branch, publish } = await setup({ files: { broken: "" } });
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("test failed");
    expect(remoteHead(branch)).toBe("");
    expect(creates()).toEqual([]);
  });

  it("reuses the open pull request after a failed create", async () => {
    const { id, branch, publish } = await setup();
    answer({ createFails: true });
    const failed = await publish();
    expect(failed.status).toBe(409);
    expect(failed.body.error).toContain("GraphQL: something went wrong");
    expect(remoteHead(branch)).not.toBe("");
    expect(repo.getTask(id)).toMatchObject({ prNumber: null, status: "ready_to_merge" });
    answer({});
    expect((await publish()).body).toMatchObject({ created: true });
    // Opened, but the task never learned of it.
    db.prepare("UPDATE tasks SET pr_number = NULL, pr_url = NULL WHERE id = ?").run(id);
    expect((await publish()).body).toMatchObject({ created: false, url: PR_URL });
    expect(scenarioNow().prs).toHaveLength(1);
    expect(repo.getTask(id)).toMatchObject({ prNumber: 5 });
  });

  it("publishes again when there is nothing new to commit", async () => {
    const { branch, publish, worktreePath } = await setup();
    expect((await publish()).body.created).toBe(true);
    const head = git(worktreePath, "rev-parse", "HEAD");
    expect((await publish()).body).toMatchObject({ created: false });
    expect(remoteHead(branch)).toBe(head);
    fs.writeFileSync(path.join(worktreePath, "feature.txt"), "newer\n");
    expect((await publish()).body).toMatchObject({ created: false });
    expect(git(bare, "show", `${branch}:feature.txt`)).toBe("newer");
  });

  it("sends on the next update what the user saved while the checks ran", async () => {
    const { branch, publish, worktreePath } = await setup({ files: { "feature.txt": "new\n", edits: "" } });
    expect((await publish()).status).toBe(200);
    expect(git(bare, "ls-tree", "--name-only", branch)).not.toContain("late.txt");
    fs.rmSync(path.join(worktreePath, "edits"));
    expect((await publish()).status).toBe(200);
    expect(git(bare, "show", `${branch}:late.txt`)).toBe("late");
  });
});
