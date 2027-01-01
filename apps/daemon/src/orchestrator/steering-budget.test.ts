import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { killProcessTree, WorktreeManager } from "@acp/core";
import { MAX_PROMPT_CHARS, promptCost, SKILL_BUDGET_LIMIT } from "@acp/shared";
import { createDaemonApp } from "../server/app.js";
import { attachmentArgvCost, expandAttachmentRefs, saveAttachment } from "../storage/attachments.js";
import { DagScheduler } from "./dag-scheduler.js";
import { cleanup, HANGS, hasSession, PREFIX, ref, setup, write } from "./run-skills.test.setup.js";

// The fixture workers have no descendants. Stop them directly on systems without taskkill access.
vi.mock("@acp/core", async (original) => {
  const core = await original<typeof import("@acp/core")>();
  return {
    ...core,
    killLeftovers: vi.fn(async () => {}),
    killProcessTree: vi.fn(async (pid: number) => {
      if (core.isProcessAlive(pid)) process.kill(pid, "SIGTERM");
    })
  };
});

afterEach(cleanup);

function fixture(adapter = "codex-cli") {
  const f = setup(adapter, { script: HANGS });
  const token = "c".repeat(64);
  const worktreeManager = new WorktreeManager();
  const { app } = createDaemonApp({ ...f, worktreeManager, token });
  const scheduler = new DagScheduler({ ...f, worktreeManager });
  const steer = (id: string, instruction: string, selection?: object) =>
    app.request(`http://127.0.0.1:4000/api/tasks/${id}/steer`, {
      method: "POST",
      headers: { Host: "127.0.0.1:4000", Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ instruction, selection })
    });
  return { ...f, steer, scheduler };
}

it("refuses an overflowing queued note and launches with the earlier note intact", async () => {
  const f = fixture();
  const note = 'Use "pnpm"';
  const room = MAX_PROMPT_CHARS - promptCost(PREFIX + "\n\nAdditional instruction:\n" + note);
  const task = f.repo.createTask({ workspaceId: f.ws.id, prompt: "x".repeat(room), queuedStart: {} });
  expect((await f.steer(task.id, note)).status).toBe(200);
  const saved = f.repo.getTask(task.id);
  const events = f.repo.listEventsByTask(task.id);
  const refused = await f.steer(task.id, "Run tests");
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: expect.stringMatching(/shorten.*note/i) });
  expect(f.repo.getTask(task.id)).toEqual(saved);
  expect(f.repo.listEventsByTask(task.id)).toEqual(events);
  await f.scheduler.tick(f.ws.id);
  expect(f.launches[0]!.input.prompt).toBe(PREFIX + saved!.prompt);
});

it("checks the frozen skill budget before accepting a note on a busy account", async () => {
  const f = fixture();
  write(path.join(f.global, "mine"), "x".repeat(20_000) + " END OF SKILL");
  const skills = [ref("mine")];
  const [skill] = await f.skills.resolve(skills, f.ws);
  const prompt = "t".repeat(SKILL_BUDGET_LIMIT - skill!.cost - PREFIX.length - 50);
  f.providerPool.acquireSlot("m1");
  const { task } = await f.orchestrator.startOrQueue(f.ws, prompt, { skills });
  f.providerPool.releaseSlot("m1");
  expect(task.status).toBe("queued");
  const events = f.repo.listEventsByTask(task.id);
  expect((await f.steer(task.id, "n".repeat(100))).status).toBe(409);
  expect(f.repo.getTask(task.id)).toEqual(task);
  expect(f.repo.listEventsByTask(task.id)).toEqual(events);
  expect((await f.steer(task.id, "Use pnpm")).status).toBe(200);
  await f.scheduler.tick(f.ws.id);
  expect(f.launches[0]!.input.prompt).toContain("Use pnpm");
  expect(f.launches[0]!.input.prompt).toContain("END OF SKILL");
});

it("accounts for attachment expansion and CLI arguments on a queued start", async () => {
  const f = fixture("claude-code");
  const { ref: file } = saveAttachment(f.dataDir, f.ws.id, "note.md", Buffer.from("test"));
  const { text, dirs } = expandAttachmentRefs(file, f.dataDir, f.ws.id);
  const room = MAX_PROMPT_CHARS - promptCost(PREFIX + "\n\nAdditional instruction:\n" + text) - attachmentArgvCost(dirs);
  const task = f.repo.createTask({ workspaceId: f.ws.id, prompt: "x".repeat(room + 1), queuedStart: {} });
  expect((await f.steer(task.id, file)).status).toBe(409);
  expect(f.repo.getTask(task.id)).toEqual(task);
});

it("rechecks the queued task after reading frozen skills if a start has already claimed it", async () => {
  const f = fixture();
  write(path.join(f.global, "mine"));
  f.providerPool.acquireSlot("m1");
  const { task } = await f.orchestrator.startOrQueue(f.ws, "fix it", { skills: [ref("mine")] });
  f.providerPool.releaseSlot("m1");
  const pinned = f.skills.pinned.bind(f.skills);
  vi.spyOn(f.skills, "pinned").mockImplementationOnce(async (...args) => {
    const result = await pinned(...args);
    await f.orchestrator.startTask(f.ws, task.prompt, { taskId: task.id });
    return result;
  });
  expect((await f.steer(task.id, "too late")).status).toBe(409);
  expect(f.repo.getTask(task.id)!.prompt).toBe(task.prompt);
  expect(f.launches[0]!.input.prompt).not.toContain("too late");
});

it("allows a note that fits the resumed session without repeating its skills", async () => {
  const f = fixture("claude-code");
  write(path.join(f.global, "mine"), "x".repeat(22_000));
  const { task } = await f.orchestrator.startTask(f.ws, "fix it", { skills: [ref("mine")] });
  await hasSession(f, task.id);
  const note = "n".repeat(4_000);
  expect((await f.steer(task.id, note)).status).toBe(200);
  expect(f.launches[1]!.resumed).toBe(true);
  expect(f.launches[1]!.input.prompt).toBe(note);
});

it("refuses a fresh handoff that would cut the selected skill before stopping the worker", async () => {
  const f = fixture("claude-code");
  write(path.join(f.global, "mine"), "x".repeat(22_000) + " END OF SKILL");
  const { task, run } = await f.orchestrator.startTask(f.ws, "fix it", { skills: [ref("mine")] });
  await hasSession(f, task.id);
  const before = f.repo.getTask(task.id);
  const events = f.repo.listEventsByTask(task.id);
  vi.mocked(killProcessTree).mockClear();
  const selection = { mode: "pinned", primary: { accountId: "m1", model: "claude-sonnet-5-6", reasoningEffort: "low" }, fallback: null };
  const refused = await f.steer(task.id, "n".repeat(4_000), selection);
  expect(killProcessTree).not.toHaveBeenCalled();
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: expect.stringMatching(/shorten.*note/i) });
  expect(f.repo.getTask(task.id)).toEqual(before);
  expect(f.repo.listEventsByTask(task.id)).toEqual(events);
  expect(f.repo.listTaskRuns(task.id)).toMatchObject([{ id: run.id, status: "running" }]);
  expect(f.launches).toHaveLength(1);
  expect(f.providerPool.getState("m1")!.activeRuns).toBe(1);
  expect((await f.steer(task.id, "Use pnpm", selection)).status).toBe(200);
  expect(f.launches[1]!.resumed).toBeFalsy();
  expect(f.launches[1]!.input.prompt).toContain("Use pnpm");
  expect(f.launches[1]!.input.prompt).toContain("END OF SKILL");
});

it("charges a Codex task no folder arguments, as its launch adds none", async () => {
  const f = fixture();
  const { ref: file } = saveAttachment(f.dataDir, f.ws.id, "note.md", Buffer.from("test"));
  const { text } = expandAttachmentRefs(file, f.dataDir, f.ws.id);
  const room = MAX_PROMPT_CHARS - promptCost(PREFIX + "\n\nAdditional instruction:\n" + text);
  const task = f.repo.createTask({ workspaceId: f.ws.id, prompt: "x".repeat(room), queuedStart: { provider: "codex-cli" } });
  expect((await f.steer(task.id, file)).status).toBe(200);
});
