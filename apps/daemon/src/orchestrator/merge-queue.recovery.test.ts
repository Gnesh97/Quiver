import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, git, setup } from "./merge-queue.test.setup.js";

afterEach(cleanup);

describe("MergeQueue: leftovers and untracked paths", { timeout: 60_000 }, () => {
  it("holds back an edit of a bootstrapped file, but not an untouched copy or the rendered env file", async () => {
    const { repo, root, task, land, mainHead } = await setup({ bootstrap: { copy: ["shared.json"] }, envTemplate: "env.example" });
    fs.writeFileSync(path.join(root, "shared.json"), "root\n");
    fs.writeFileSync(path.join(root, "env.example"), "A=1\n");
    git(root, "add", "."); git(root, "commit", "-m", "shared");
    const a = await task({ "a.txt": "a\n", ".env": "PORT=1\n", "shared.json": "root\n" });
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");

    const before = mainHead();
    const b = await task({ "b.txt": "b\n", "shared.json": "worker\n" });
    await land(b);
    expect(mainHead()).toBe(before);
    expect(fs.readFileSync(path.join(b.worktreePath!, "shared.json"), "utf8")).toBe("worker\n");
    expect(repo.listInboxItems({ taskId: b.id })[0]).toMatchObject({ detail: expect.stringContaining("shared.json"), payload: { retry: true } });
  });

  it("reports an ignored denied file that is dropped with the worktree", async () => {
    const { repo, root, task, land } = await setup();
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), ".env\ncache/\n");
    const a = await task({ "a.txt": "a\n", ".env": "S=1\n" });
    fs.mkdirSync(path.join(a.worktreePath!, "cache"));
    fs.writeFileSync(path.join(a.worktreePath!, "cache", "x"), "x");
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    const { summary } = repo.listEventsByTask(a.id).find((e) => e.type === "merge.completed")!.payload;
    expect(summary).toMatch(/Not merged.*: \.env$/);
  });

  it("holds back links the worker created, but not the bootstrapped ones", async () => {
    const { repo, orchestrator, root, dir, task, land, mainFiles } = await setup({ bootstrap: { link: ["shared"] } });
    const target = path.join(dir, "target");
    for (const folder of [target, path.join(root, "shared")]) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "x.txt"), "x\n");
    }
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "/shared/x.txt\n");
    const a = await task({ "a.txt": "a\n" });
    fs.symlinkSync(path.join(root, "shared"), path.join(a.worktreePath!, "shared"), "junction");
    const link = path.join(a.worktreePath!, "linked");
    fs.symlinkSync(target, link, "junction");
    await land(a);
    const [item] = repo.listInboxItems({ taskId: a.id });
    expect(item).toMatchObject({ payload: { retry: true }, detail: expect.stringMatching(/symbolic links[^]*\nlinked$/) });
    expect(mainFiles()).not.toContain("a.txt");

    fs.rmSync(link);
    await orchestrator.resolveInboxItem(item!.id, "approved");
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(mainFiles()).toContain("a.txt");
    expect(fs.readFileSync(path.join(target, "x.txt"), "utf8")).toBe("x\n");
  });

  it("saves files that appear while the merge is tested before it deletes the worktree", async () => {
    const { repo, dataDir, task, land, mainFiles } = await setup({
      verify: () => "const fs = require('fs'); fs.mkdirSync('out'); fs.writeFileSync('out/late.txt', 'late'); fs.writeFileSync('README.md', 'edited'); fs.rmSync('a.txt')"
    });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(repo.getTask(a.id)).toMatchObject({ status: "done", worktreePath: null });
    expect(fs.existsSync(a.worktreePath!)).toBe(false);
    const saved = path.join(dataDir, "leftovers", a.id);
    expect(fs.readFileSync(path.join(saved, "out", "late.txt"), "utf8")).toBe("late");
    expect(fs.readFileSync(path.join(saved, "README.md"), "utf8")).toBe("edited");
    expect(mainFiles()).not.toContain("out/late.txt");
    expect(repo.listEventsByTask(a.id).at(-1)).toMatchObject({ type: "merge.completed", payload: { summary: expect.stringContaining(saved) } });
  });

  it("keeps the worktree when such files are too large to be copied", async () => {
    const { repo, dataDir, task, land, mainFiles } = await setup({
      maxLeftoverBytes: 10,
      verify: () => "const fs = require('fs'); fs.mkdirSync('out'); for (const n of [1, 2, 3]) fs.writeFileSync('out/' + n, 'late')"
    });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(mainFiles()).toContain("a.txt");
    expect(repo.getTask(a.id)).toMatchObject({ status: "done", worktreePath: a.worktreePath, portBase: null });
    expect(fs.readdirSync(path.join(a.worktreePath!, "out"))).toEqual(["1", "2", "3"]);
    expect(fs.existsSync(path.join(dataDir, "leftovers"))).toBe(false);
    const { summary } = repo.listEventsByTask(a.id).find((e) => e.type === "merge.completed")!.payload;
    expect(summary).toContain(a.worktreePath);
    expect(summary).toContain("out/1");
  });

  it("tells the user not to delete a dirty submodule, and does not land its removal", async () => {
    const { repo, root, dir, orchestrator, task, land, mainHead, mainFiles } = await setup();
    const origin = path.join(dir, "origin");
    git(root, "clone", "-q", root, origin);
    git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "sub");
    git(root, "commit", "-m", "submodule");
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    git(a.worktreePath!, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    fs.writeFileSync(path.join(a.worktreePath!, "sub", "README.md"), "edit\n");
    await land(a);
    const dirty = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(dirty).toMatchObject({ payload: { retry: true }, detail: expect.stringMatching(/Submodules\.[^]*do not delete them[^]*\nsub$/) });

    fs.rmSync(path.join(a.worktreePath!, "sub"), { recursive: true, force: true });
    await orchestrator.resolveInboxItem(dirty.id, "approved");
    await land(a);
    expect(mainHead()).toBe(before);
    const removed = repo.listInboxItems({ taskId: a.id }).find((item) => item.status === "pending")!;
    expect(removed).toMatchObject({ payload: { retry: true }, detail: expect.stringMatching(/remove these submodules[^]*\nsub$/) });

    // Exactly what the item says.
    git(a.worktreePath!, "checkout", "main", "--", ".gitmodules", "sub");
    await orchestrator.resolveInboxItem(removed.id, "approved");
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(mainFiles()).toEqual(expect.arrayContaining(["a.txt", "sub"]));
  });

  it("keeps the worktree when such files cannot be saved", async () => {
    const { repo, dataDir, task, land } = await setup({ verify: () => "require('fs').writeFileSync('late.txt', 'late')" });
    fs.writeFileSync(path.join(dataDir, "leftovers"), "in the way");
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ payload: { retry: true }, detail: expect.stringContaining("could not be saved") });
    expect(fs.readFileSync(path.join(a.worktreePath!, "late.txt"), "utf8")).toBe("late");
  });

  it("keeps an ignored repository that holds commits of its own", async () => {
    const { repo, root, task, mainHead, land } = await setup();
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "ignored/\n");
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    const nested = path.join(a.worktreePath!, "ignored", "nested");
    git(root, "clone", "-q", root, nested);
    git(nested, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "mine");
    await land(a);
    expect(mainHead()).toBe(before);
    expect(fs.existsSync(path.join(nested, "README.md"))).toBe(true);
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ detail: expect.stringContaining("ignored/nested"), payload: { retry: true } });
  });
});
