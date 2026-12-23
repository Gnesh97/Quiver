import { describe, expect, it } from "vitest";
import {
  AdapterCapabilitiesSchema,
  EventSchema,
  RuntimeInfoSchema,
  TaskRunSchema,
  TaskSchema,
  WorkspaceSchema
} from "./index.js";

describe("@acp/shared schemas", () => {
  it("validates workspace, task, run, event, capabilities, and runtime info", () => {
    const ws = WorkspaceSchema.parse({
      id: "ws_1",
      name: "demo",
      rootPath: "C:/repo/demo",
      mainBranch: "main",
      createdAt: "2026-12-23T19:00:00.000Z",
      updatedAt: "2026-12-23T19:00:00.000Z"
    });
    expect(ws.mainBranch).toBe("main");

    const task = TaskSchema.parse({
      id: "task_1",
      workspaceId: ws.id,
      prompt: "Fix unit test",
      status: "queued",
      worktreePath: null,
      branchName: null,
      createdAt: "2026-12-23T19:00:00.000Z",
      updatedAt: "2026-12-23T19:00:00.000Z"
    });
    expect(task.status).toBe("queued");

    const run = TaskRunSchema.parse({
      id: "run_1",
      taskId: task.id,
      provider: "codex-cli",
      status: "running",
      pid: 4242,
      logPath: "data/runs/run_1.jsonl",
      exitCode: null,
      startedAt: "2026-12-23T19:00:01.000Z",
      endedAt: null
    });
    expect(run.pid).toBe(4242);

    const ev = EventSchema.parse({
      id: 1,
      taskId: task.id,
      runId: run.id,
      type: "run.output",
      payload: { stream: "stdout", text: "hello" },
      logOffset: 0,
      createdAt: "2026-12-23T19:00:02.000Z"
    });
    expect(ev.logOffset).toBe(0);

    const caps = AdapterCapabilitiesSchema.parse({
      supportsJsonStream: true,
      supportsMidFlightSteering: false,
      supportsSessionResume: true,
      supportsMcpInjection: true,
      supportsEffortFlag: true,
      supportsApprovalHook: false
    });
    expect(caps.supportsJsonStream).toBe(true);

    const runtime = RuntimeInfoSchema.parse({
      port: 43120,
      token: "a".repeat(64),
      pid: 9001,
      startedAt: "2026-12-23T19:00:00.000Z"
    });
    expect(runtime.port).toBe(43120);
  });

  it("rejects invalid task status and short runtime token", () => {
    expect(() =>
      TaskSchema.parse({
        id: "t1",
        workspaceId: "w1",
        prompt: "x",
        status: "unknown_status",
        worktreePath: null,
        branchName: null,
        createdAt: "2026-12-23T19:00:00.000Z",
        updatedAt: "2026-12-23T19:00:00.000Z"
      })
    ).toThrow();

    expect(() =>
      RuntimeInfoSchema.parse({
        port: 43120,
        token: "short",
        pid: 1,
        startedAt: "2026-12-23T19:00:00.000Z"
      })
    ).toThrow();
  });
});
