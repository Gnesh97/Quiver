import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  answer, bare, cleanupGithubPublishEnv, creates, db, dir, ghCalls, git, initGithubPublishEnv,
  PR_URL, remoteHead, repo, root, setup
} from "./github-publish.test.setup.js";

beforeEach(initGithubPublishEnv);
afterEach(cleanupGithubPublishEnv);

describe("publishing a task: push safety and scrubbing", () => {
  it.each(["advanced", "closed", "secret"])("refuses to update a pull request when %s", async (mode) => {
    const { id, worktreePath, publish } = await setup();
    const head = remoteHead("main");
    db.prepare("UPDATE tasks SET pr_number = 5, pr_url = ?, pr_head_branch = 'fix', pr_head_oid = ? WHERE id = ?")
      .run(PR_URL, head, id);
    const remote = mode === "advanced"
      ? git(bare, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit-tree", "main^{tree}", "-p", head, "-m", "advanced")
      : head;
    git(bare, "update-ref", "refs/heads/fix", remote);
    answer({ prs: mode === "closed" ? [] : [{ number: 5, url: PR_URL, head: "fix" }] });
    if (mode === "secret") {
      fs.writeFileSync(path.join(worktreePath, "feature.txt"), "ghp_" + "a".repeat(30));
      git(worktreePath, "add", "feature.txt");
      git(worktreePath, "commit", "-qm", "new secret");
    }
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain({ advanced: "The pull request branch changed", closed: "not open", secret: "A secret" }[mode]);
    expect(remoteHead("fix")).toBe(remote);
    expect(creates()).toEqual([]);
  });

  it("never passes --force or --no-verify", async () => {
    const trace = path.join(dir, "git-trace.log");
    vi.stubEnv("GIT_TRACE", trace);
    const { branch, publish, worktreePath } = await setup();
    // The project's own hook runs, and its refusal holds.
    const hooks = path.join(dir, "hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-push"), "#!/bin/sh\necho blocked by hook >&2\nexit 1\n", { mode: 0o755 });
    git(root, "config", "core.hooksPath", hooks);
    const blocked = await publish();
    expect(blocked.body.error).toContain("blocked by hook");
    expect(remoteHead(branch)).toBe("");
    git(root, "config", "--unset", "core.hooksPath");
    expect((await publish()).status).toBe(200);
    // A rewritten branch is refused, not forced over what GitHub has.
    const published = remoteHead(branch);
    git(worktreePath, "commit", "-q", "--amend", "-m", "rewritten");
    expect((await publish()).status).toBe(409);
    expect(remoteHead(branch)).toBe(published);
    // What git itself was asked to do, after the push of the setup.
    const pushes = fs.readFileSync(trace, "utf8").split("\n").flatMap((line) => / built-in: git push (.*)$/.exec(line)?.[1] ?? [])
      .filter((args) => args.includes(`refs/heads/${branch}`));
    expect(pushes).toHaveLength(3);
    for (const args of pushes) {
      expect(args).toMatch(new RegExp(`^--no-follow-tags --recurse-submodules=no origin [0-9a-f]{40}:refs/heads/${branch}$`));
    }
  });

  it("refuses when git would push to another repository", async () => {
    const { branch, publish } = await setup();
    const refused = async () => {
      const res = await publish();
      expect(res.status).toBe(409);
      expect(res.body.error).toContain("push address");
      expect(remoteHead(branch)).toBe("");
      expect(creates()).toEqual([]);
    };
    git(root, "config", "remote.origin.pushurl", "git@github.com:evil/app.git");
    await refused();
    // A second address next to the right one gets the branch too.
    git(root, "config", "remote.origin.pushurl", "git@github.com:acme/app.git");
    git(root, "config", "--add", "remote.origin.pushurl", path.join(dir, "elsewhere.git"));
    await refused();
    git(root, "config", "--unset-all", "remote.origin.pushurl");
    git(root, "config", "url.git@github.com:evil/.pushInsteadOf", "git@github.com:acme/");
    await refused();
    git(root, "config", "--remove-section", "url.git@github.com:evil/");
    expect((await publish()).status).toBe(200);
  });

  // Put together here, so that this file holds nothing that looks like a secret.
  const secret = `ghp_${"a".repeat(30)}`;

  it("refuses a secret in an added line, also one a later commit takes back", async () => {
    const { branch, publish, worktreePath } = await setup();
    fs.writeFileSync(path.join(worktreePath, "config file.js"), `const key = "${secret}";\n`);
    git(worktreePath, "add", "-A");
    git(worktreePath, "commit", "-qm", "add config");
    const bad = git(worktreePath, "rev-parse", "--short=10", "HEAD");
    git(worktreePath, "rm", "-q", "config file.js");
    git(worktreePath, "commit", "-qm", "remove config");
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain(`config file.js in commit ${bad}`);
    expect(res.body.error).not.toContain(secret);
    expect(remoteHead(branch)).toBe("");
  });

  it("refuses a secret in a commit message", async () => {
    const { branch, publish, commit, worktreePath } = await setup();
    commit("a.txt", `use ${secret}`);
    const bad = git(worktreePath, "rev-parse", "--short=10", "HEAD");
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain(`message of commit ${bad}`);
    expect(res.body.error).not.toContain(secret);
    expect(remoteHead(branch)).toBe("");
  });

  it("refuses paths of this machine, but not addresses or look-alike paths", async () => {
    const ok = await setup({ files: { "ok.txt": `ann@example.com ssh://git@github.com/a/b src${os.homedir().replace(/\\/g, "/")}/x\n` } });
    expect((await ok.publish()).status).toBe(200);
    const published = remoteHead(ok.branch);
    for (const local of [root, ok.worktreePath, path.join(dir, "data"), os.homedir()]) {
      fs.writeFileSync(path.join(ok.worktreePath, "local.txt"), `see ${local}/notes\n`);
      const res = await ok.publish();
      expect(res.body.error).toContain("local.txt in commit");
      expect(remoteHead(ok.branch)).toBe(published);
      git(ok.worktreePath, "reset", "-q", "--hard", published);
    }
  });

  it("keeps paths and secrets of the task's text out of its own commit subject", async () => {
    const { id, publish, worktreePath } = await setup();
    db.prepare("UPDATE tasks SET prompt = ? WHERE id = ?").run(`Fix ${os.homedir()} and /opt/tool/bin ${secret}`, id);
    expect((await publish()).status).toBe(200);
    expect(git(worktreePath, "log", "-1", "--format=%s")).toBe("acp: Fix . and [path] [REDACTED_SECRET]");
  });

  it("does not open a second pull request once the task's own is closed", async () => {
    const { branch, publish, worktreePath } = await setup();
    expect((await publish()).status).toBe(200);
    const published = remoteHead(branch);
    answer({});
    fs.writeFileSync(path.join(worktreePath, "feature.txt"), "newer\n");
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("#5 is not open");
    expect(remoteHead(branch)).toBe(published);
    expect(creates()).toHaveLength(1);
  });

  it("refuses when the branch moved while it was tested", async () => {
    const { branch, publish } = await setup({ files: { moves: "" } });
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("changed while the checks ran");
    expect(remoteHead(branch)).toBe("");
  });

  it("remembers that the branch was sent when the pull request could not be opened", async () => {
    const { id, publish } = await setup();
    expect(repo.getTask(id)).toMatchObject({ branchPushed: false });
    answer({ createFails: true });
    expect((await publish()).status).toBe(409);
    expect(repo.getTask(id)).toMatchObject({ branchPushed: true, prNumber: null });
  });

  it("keeps the task mergeable after a rejected push", async () => {
    const { id, publish } = await setup();
    fs.writeFileSync(path.join(bare, "hooks", "pre-receive"), "#!/bin/sh\necho protected >&2\nexit 1\n", { mode: 0o755 });
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("protected");
    expect(repo.getTask(id)).toMatchObject({ status: "ready_to_merge", mergeQueuedAt: null, prNumber: null });
    expect(creates()).toEqual([]);
  });

  it("pushes only the task branch", async () => {
    const { publish, worktreePath, branch, commit } = await setup();
    commit("a.txt", "work");
    git(worktreePath, "tag", "-a", "v9", "-m", "tag");
    git(root, "config", "push.followTags", "true");
    expect((await publish()).status).toBe(200);
    expect(git(bare, "for-each-ref", "--format=%(refname)").split("\n").sort()).toEqual([`refs/heads/${branch}`, "refs/heads/main"]);
    git(worktreePath, "checkout", "-q", "-b", "elsewhere");
    expect((await publish()).body.error).toContain("another branch");
  });

  it("refuses a task that is not waiting to be merged", async () => {
    const { id, publish } = await setup();
    repo.setMergeQueuedAt(id, new Date().toISOString());
    expect((await publish()).status).toBe(409);
    repo.setMergeQueuedAt(id, null);
    repo.updateTaskStatus(id, "failed");
    expect((await publish()).status).toBe(409);
    expect((await publish("task_nope")).status).toBe(404);
    expect(ghCalls()).toEqual([]);
  });
});
