import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorktreeManager } from "@acp/core";
import { SKILL_BUDGET_LIMIT } from "@acp/shared";
import { createDaemonApp } from "../server/app.js";
import { clampCliPrompt } from "./verification-gate.js";
import {
  added, cleanup, cleanups, DIFF, edit, HANGS, hasSession, RATE_LIMITED, ref, says, setup, write
} from "./run-skills.test.setup.js";

afterEach(cleanup);

describe("skills of a continued task: steering and recovery", () => {
  it("the next CLI gets its own catalog", async () => {
    const f = setup("claude-code", { second: "codex-cli", scripts: [RATE_LIMITED] });
    const ofClaude = write(path.join(f.home, ".claude", "skills", "of-claude"));
    const ofCodex = write(path.join(f.home, ".codex", "skills", "of-codex"));
    for (const dir of [ofClaude, ofCodex]) await f.skills.choose(dir, "keep");
    const { task } = await f.orchestrator.startTask(f.ws, "do it");
    await f.settled(task.id);
    const [first, second] = f.launches.map((l) => l.input.prompt) as [string, string];
    expect(first).toContain("- of-codex:");
    expect(first).not.toContain("- of-claude:");
    expect(second).toContain("- of-claude:");
    expect(second).not.toContain("- of-codex:");
    expect(f.repo.skills.listRunSkills(f.repo.listTaskRuns(task.id)[1]!.id).map((s) => s.name)).toEqual(["of-claude"]);
  });

  it("a resumed session gets only the skills that the note adds, and keeps what it was offered", async () => {
    const f = setup("claude-code", { scripts: [HANGS, HANGS] });
    write(path.join(f.global, "mine"));
    write(path.join(f.global, "late"));
    const other = write(path.join(f.global, "other"));
    const { task, run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await hasSession(f, task.id);
    const offered = f.repo.skills.listRunSkills(run.id).find((s) => s.name === "other")!;
    edit(other);

    const second = await f.orchestrator.steerTask(task.id, "faster", [ref("late")]);
    const { input, resumed } = f.launches[1]!;
    expect(resumed).toBe(true);
    expect(input.prompt).toMatch(/^faster\n\n# Selected skills/);
    expect(input.prompt).toContain("Body of late");
    expect(input.prompt).not.toContain("Body of mine");
    expect(input.prompt).not.toContain("# Available skills");
    expect(f.repo.skills.listTaskSkills(task.id).map((s) => s.name)).toEqual(["mine", "late"]);
    expect(f.repo.skills.listRunSkills(second.runId!)).toMatchObject([
      { name: "mine", selected: true }, { name: "late", selected: true }, { name: "other", hash: offered.hash, selected: false }]);
    expect(added(f, task.id)).toEqual(["mine", "late"]);

    await vi.waitFor(() => expect(f.repo.listTaskRuns(task.id)[1]?.externalSessionId).toBe("sess-1"), { timeout: 20_000 });
    await f.orchestrator.steerTask(task.id, "slower");
    expect(f.launches[2]!.input.prompt).toBe("slower");
  });

  it("a note's skill replaces the task's skill of the same name", async () => {
    const f = setup("claude-code", { scripts: [HANGS] });
    write(path.join(f.builtin, "foo"), "OLD FOO");
    write(path.join(f.global, "foo"), "NEW FOO");
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("foo", "builtin")] });
    await hasSession(f, task.id);

    const second = await f.orchestrator.steerTask(task.id, "go", [ref("foo")]);

    expect(f.launches[1]!.input.prompt).toContain("NEW FOO");
    expect(f.repo.skills.listTaskSkills(task.id)).toMatchObject([ref("foo")]);
    expect(f.repo.skills.listRunSkills(second.runId!)).toMatchObject([{ ...ref("foo"), selected: true }]);
  });

  it("refuses a note whose skills do not fit, and the run goes on", async () => {
    const f = setup("claude-code", { scripts: [HANGS] });
    for (const name of ["big", "big2"]) write(path.join(f.global, name), "x".repeat(SKILL_BUDGET_LIMIT / 2));
    const { task } = await f.orchestrator.startTask(f.ws, "do it");
    await hasSession(f, task.id);
    for (const names of [["big", "big2"], ["gone"]]) {
      await expect(f.orchestrator.steerTask(task.id, "go", names.map((name) => ref(name)))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(f.launches).toHaveLength(1);
    expect(f.repo.getTask(task.id)!.status).toBe("running");
    expect(f.repo.skills.listTaskSkills(task.id)).toEqual([]);
  });

  it("an approval after a restart keeps the skills, also beside a larger context", async () => {
    const f = setup();
    write(path.join(f.global, "mine"), `${"x".repeat(9_000)} END OF SKILL`);
    write(path.join(f.global, "other"));
    const { task, run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", "Cannot find module './x'", {});
    // Nothing of the first run is in memory here.
    const restarted = f.newOrchestrator();
    cleanups.push(() => restarted.stopAll());
    await restarted.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    const { prompt } = f.launches[1]!.input;
    expect(prompt).toContain("END OF SKILL");
    expect(prompt).toContain("- other: About other");
    expect(prompt).toContain(DIFF);
    expect(prompt).toContain("# Repository Context");
  });

  it("keeps the review comment whole beside long skills, and refuses a fix that has no room for it", async () => {
    const f = setup();
    write(path.join(f.global, "mine"), `${"x".repeat(18_000)} END OF SKILL`);
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    const at = { taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, codeSnippet: `CODE ${"c".repeat(3_900)}` };

    const fits = f.repo.createDiffComment({ ...at, body: `${"b".repeat(2_500)} END OF COMMENT` });
    await f.orchestrator.runDiffCommentFix(task.id, fits.id);
    await f.settled(task.id);
    const prompt = clampCliPrompt(f.launches[1]!.input.prompt);
    for (const part of ["END OF COMMENT", "CODE ccc", "END OF SKILL"]) expect(prompt).toContain(part);

    const status = f.repo.getTask(task.id)!.status;
    const tooLong = f.repo.createDiffComment({ ...at, body: '"'.repeat(4_000) });
    await expect(f.orchestrator.runDiffCommentFix(task.id, tooLong.id)).rejects
      .toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("comment does not fit") });
    expect(f.launches).toHaveLength(2);
    expect(f.repo.getDiffComment(tooLong.id)!.status).toBe("open");
    expect(f.repo.getTask(task.id)!.status).toBe(status);
    expect(f.providerPool.getState("m1")!.activeRuns).toBe(0);
  });

  it("keeps the review comment in an approved recovery with a larger context", async () => {
    const f = setup();
    const { task } = await f.orchestrator.startTask(f.ws, "do it");
    await f.settled(task.id);
    const comment = f.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1,
      codeSnippet: "c".repeat(4_000), body: `${"b".repeat(3_900)} END OF COMMENT` });
    const { run } = await f.orchestrator.runDiffCommentFix(task.id, comment.id);
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", `Cannot find module ${"r".repeat(3_900)}`, {});
    await f.orchestrator.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    const prompt = clampCliPrompt(f.launches[2]!.input.prompt);
    expect(prompt).toContain("END OF COMMENT");
    expect(prompt).toContain("# Repository Context");
  });

  it.each([false, true])("keeps the larger context beside the long task of a comment fix (chosen skills: %s)", async (chosen) => {
    const f = setup();
    fs.writeFileSync(path.join(f.ws.rootPath, "AGENTS.md"), `REPO RULES ${"r".repeat(chosen ? 1_000 : 6_000)}\n`);
    fs.writeFileSync(path.join(f.ws.rootPath, "code.txt"), "frobnicate MATCHED FILE\n");
    execFileSync("git", ["add", "."], { cwd: f.ws.rootPath });
    execFileSync("git", ["commit", "-m", "rules"], { cwd: f.ws.rootPath });
    write(path.join(f.global, "mine"), `${"x".repeat(4_000)} END OF SKILL`);
    const { task } = await f.orchestrator.startTask(f.ws, `do it ${"long task ".repeat(1_900)}`, { skills: chosen ? [ref("mine")] : [] });
    await f.settled(task.id);
    const comment = f.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1,
      codeSnippet: "c".repeat(1_000), body: "frobnicate END OF COMMENT" });
    const { run } = await f.orchestrator.runDiffCommentFix(task.id, comment.id);
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", "Cannot find module './x'", {});
    // Nothing of the first run is in memory here.
    const restarted = f.newOrchestrator();
    cleanups.push(() => restarted.stopAll());
    await restarted.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    const prompt = clampCliPrompt(f.launches[2]!.input.prompt);
    const parts = ["END OF COMMENT", "Original task, for background: do it", "REPO RULES", "MATCHED FILE", ...(chosen ? ["END OF SKILL"] : [])];
    for (const part of parts) expect(prompt).toContain(part);
  });

  it("searches the repository for the words of the reviewer, not for the headings around them", async () => {
    const f = setup();
    fs.writeFileSync(path.join(f.ws.rootPath, "about.txt"), "inline diff review target file\n");
    fs.writeFileSync(path.join(f.ws.rootPath, "code.txt"), "frobnicate\n");
    execFileSync("git", ["add", "."], { cwd: f.ws.rootPath });
    execFileSync("git", ["commit", "-m", "files"], { cwd: f.ws.rootPath });
    const { task } = await f.orchestrator.startTask(f.ws, "do it");
    await f.settled(task.id);
    const comment = f.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "Rename frobnicate" });
    const { run } = await f.orchestrator.runDiffCommentFix(task.id, comment.id);
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", "Cannot find module './x'", {});
    const restarted = f.newOrchestrator();
    cleanups.push(() => restarted.stopAll());
    await restarted.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    const { prompt } = f.launches[2]!.input;
    expect(prompt).toContain("## code.txt");
    expect(prompt).not.toContain("## about.txt");
  });

  it("searches for the name of the reviewed file when the comment has no words to search for", async () => {
    const f = setup();
    fs.writeFileSync(path.join(f.ws.rootPath, "index.txt"), "see README.md\n");
    execFileSync("git", ["add", "."], { cwd: f.ws.rootPath });
    execFileSync("git", ["commit", "-m", "files"], { cwd: f.ws.rootPath });
    const { task } = await f.orchestrator.startTask(f.ws, "one two three four five six seven eight nine ten");
    await f.settled(task.id);
    const comment = f.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "Fix it" });
    const { run } = await f.orchestrator.runDiffCommentFix(task.id, comment.id);
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", "Cannot find module './x'", {});
    const restarted = f.newOrchestrator();
    cleanups.push(() => restarted.stopAll());
    await restarted.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    expect(f.launches[2]!.input.prompt).toContain("## index.txt");
  });

  it("saves no comment whose fix is refused for its length", async () => {
    const f = setup();
    write(path.join(f.global, "mine"), "x".repeat(18_000));
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    const token = "c".repeat(64);
    const { app } = createDaemonApp({ repo: f.repo, orchestrator: f.orchestrator, worktreeManager: new WorktreeManager(), token, dataDir: f.dataDir });
    const send = (triggerFix: boolean) => app.request(`http://127.0.0.1:4000/api/tasks/${task.id}/comments`, {
      method: "POST", headers: { Host: "127.0.0.1:4000", Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ filePath: "README.md", startLine: 1, endLine: 1, body: '"'.repeat(4_000), triggerFix })
    });
    const refused = await send(true);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain("comment does not fit");
    expect(f.repo.listDiffComments(task.id)).toEqual([]);
    // As a note it needs no room.
    expect((await send(false)).status).toBe(201);
    expect(f.launches).toHaveLength(1);
  });

  it("starts no worker once a stop came in while the skills were read", async () => {
    const f = setup();
    const readOnlyPaths = f.skills.readOnlyPaths.bind(f.skills);
    let stopped: Promise<boolean> | undefined;
    vi.spyOn(f.skills, "readOnlyPaths").mockImplementationOnce(async () => {
      stopped = f.orchestrator.stopTask(f.repo.listTasks()[0]!.id);
      return readOnlyPaths();
    });

    await expect(f.orchestrator.startTask(f.ws, "do it")).rejects.toMatchObject({ code: "STOPPED" });
    await stopped;
    expect(f.launches).toHaveLength(0);
    const [first] = f.repo.listTasks();
    expect(first).toMatchObject({ status: "failed", worktreePath: null });
    expect(f.repo.listTaskRuns(first!.id)).toEqual([]);
    expect(f.providerPool.getState("m1")!.activeRuns).toBe(0);
  });

  it("leaves a queued task queued when the service stops while its skills are read", async () => {
    const f = setup();
    f.providerPool.acquireSlot("m1");
    const { task } = await f.orchestrator.startOrQueue(f.ws, "do it", {});
    f.providerPool.releaseSlot("m1");
    let stopped: Promise<void> | undefined;
    vi.spyOn(f.skills, "readOnlyPaths").mockImplementationOnce(async () => {
      stopped = f.orchestrator.stopAll();
      return [];
    });
    const [waiting] = f.orchestrator.waitingTasks(f.ws.id);
    await expect(f.orchestrator.startTask(f.ws, task.prompt, { ...waiting!.options, taskId: task.id })).rejects.toMatchObject({ code: "STOPPED" });
    await stopped;
    expect(f.launches).toHaveLength(0);
    expect(f.repo.getTask(task.id)!.status).toBe("queued");
  });

  it("keeps the larger context of an approved recovery beside long skills", async () => {
    const f = setup();
    fs.writeFileSync(path.join(f.ws.rootPath, "AGENTS.md"), "REPO RULES\n");
    execFileSync("git", ["add", "."], { cwd: f.ws.rootPath });
    execFileSync("git", ["commit", "-m", "rules"], { cwd: f.ws.rootPath });
    write(path.join(f.global, "mine"), `${"x".repeat(20_000)} END OF SKILL`);
    for (let i = 0; i < 40; i++) write(path.join(f.global, `other-${i}`));
    const { task, run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", `Cannot find module './x' ${"r".repeat(3_900)}`, {});
    await f.orchestrator.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    const prompt = clampCliPrompt(f.launches[1]!.input.prompt);
    for (const part of ["Cannot find module", "## Original Task\ndo it", "END OF SKILL", "# Repository Context", "REPO RULES"]) expect(prompt).toContain(part);
  });

  it("tells the MCP server which run asks, and records a skill read by path once", async () => {
    const f = setup();
    write(path.join(f.global, "one"));
    f.agent.onLaunch = ({ input }) => {
      const read = says({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: path.join(input.addDirs![0]!, "SKILL.md") } }] } });
      f.agent.scripts = [read + read];
    };
    const { task, run } = await f.orchestrator.startTask(f.ws, "do it");
    const url = new URL(f.launches[0]!.input.mcpBridge!.env.ACP_MCP_URL!);
    expect(url.searchParams.get("runId")).toBe(run.id);
    await f.settled(task.id);
    const used = f.repo.listEventsByTask(task.id).filter((e) => e.type === "skill.used");
    expect(used).toMatchObject([{ runId: run.id, payload: { name: "one" } }]);
  });
});
