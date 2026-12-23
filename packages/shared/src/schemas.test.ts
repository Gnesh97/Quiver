import { describe, expect, it } from "vitest";
import {
  AdapterCapabilitiesSchema,
  EventSchema,
  RuntimeInfoSchema,
  TaskRunSchema,
  TaskSchema,
  WorkspaceSchema,
  DryRunPreviewSchema,
  ProvidersFileSchema,
  ProviderStateSchema,
  TASK_PROFILES,
  WsServerMessageSchema,
  AcpProjectConfigSchema,
  CreateDiffCommentInputSchema,
  DEFAULT_DENY_PATHS
} from "./index.js";

describe("@acp/shared Phase 1B schemas", () => {
  it("validates .acp.yaml defaults and rejects escaping paths", () => {
    const cfg = AcpProjectConfigSchema.parse({ version: 1 });
    expect(cfg.bootstrap.link).toEqual([]);
    expect(cfg.bootstrap.copy).toEqual([]);
    expect(cfg.env.target).toBe(".env");
    expect(cfg.env.denyPaths).toEqual(DEFAULT_DENY_PATHS);

    expect(() => AcpProjectConfigSchema.parse({ version: 1, bootstrap: { link: ["../outside"] } })).toThrow();
    expect(() => AcpProjectConfigSchema.parse({ version: 1, bootstrap: { copy: ["/etc/passwd"] } })).toThrow();
    expect(() => AcpProjectConfigSchema.parse({ version: 1, env: { template: "C:\\secret\\.env" } })).toThrow();
  });

  it("validates diff comment inputs and WS diff.comment.updated message", () => {
    const ok = CreateDiffCommentInputSchema.parse({
      filePath: "src/app.ts",
      startLine: 10,
      endLine: 14,
      codeSnippet: "const x = 1;",
      body: "Guard null input"
    });
    expect(ok.triggerFix).toBe(true);

    expect(() =>
      CreateDiffCommentInputSchema.parse({ filePath: "src/app.ts", startLine: 15, endLine: 10, body: "bad range" })
    ).toThrow();
    expect(() =>
      CreateDiffCommentInputSchema.parse({ filePath: "../escape.ts", startLine: 1, endLine: 2, body: "nope" })
    ).toThrow();

    const now = new Date().toISOString();
    expect(() =>
      WsServerMessageSchema.parse({
        kind: "diff.comment.updated",
        comment: {
          id: "cmt_1",
          taskId: "task_1",
          filePath: "src/app.ts",
          startLine: 10,
          endLine: 14,
          codeSnippet: "const x = 1;",
          body: "Guard null input",
          status: "open",
          triggeredRunId: null,
          createdAt: now,
          resolvedAt: null
        }
      })
    ).not.toThrow();
  });
});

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

describe("@acp/shared Phase 1A schemas", () => {
  it("validates providers file, provider state, dry-run preview, profiles, and resync WS frame", () => {
    const file = ProvidersFileSchema.parse({
      version: 1,
      defaultCooldownSec: 300,
      maxHandoffs: 2,
      memberships: [
        {
          id: "codex-primary",
          adapter: "codex-cli",
          label: "Codex Primary",
          binary: "codex",
          priority: 1,
          concurrencyLimit: 2,
          windowLimit: 60,
          windowDurationSec: 18000,
          enabled: true
        }
      ],
      errorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }
    });
    expect(file.memberships[0]?.id).toBe("codex-primary");

    const state = ProviderStateSchema.parse({
      membershipId: "codex-primary",
      adapter: "codex-cli",
      label: "Codex Primary",
      priority: 1,
      enabled: true,
      healthStatus: "healthy",
      activeRuns: 0,
      concurrencyLimit: 2,
      windowCount: 1,
      windowLimit: 60,
      windowStartedAt: "2026-12-23T18:00:00.000Z",
      cooldownUntil: null,
      lastError: null,
      lastHealthCheckAt: null,
      manualResetAt: null
    });
    expect(state.healthStatus).toBe("healthy");

    const preview = DryRunPreviewSchema.parse({
      workspaceId: "ws_1",
      profile: "quick_fix",
      selectedMembershipId: "codex-primary",
      adapter: "codex-cli",
      fallbackOrder: ["claude-primary"],
      branchName: "acp/preview",
      dirtyRepo: false,
      capabilities: {
        supportsJsonStream: true,
        supportsMidFlightSteering: false,
        supportsSessionResume: true,
        supportsMcpInjection: true,
        supportsEffortFlag: true,
        supportsApprovalHook: false
      },
      warnings: []
    });
    expect(preview.fallbackOrder).toEqual(["claude-primary"]);
    expect(TASK_PROFILES.quick_fix.label).toBe("Quick Fix");

    const resync = WsServerMessageSchema.parse({
      kind: "resync.required",
      taskId: "task_1",
      runId: "run_1"
    });
    expect(resync.kind).toBe("resync.required");

    const synced = WsServerMessageSchema.parse({
      kind: "providers.synced",
      providers: [state]
    });
    expect(synced.kind).toBe("providers.synced");

    expect(() =>
      ProvidersFileSchema.parse({
        ...file,
        errorRules: { rate_limit: ["[unclosed"], auth: [], transient: [] }
      })
    ).toThrow(/Invalid regular expression/);

    const taskWithCounts = TaskSchema.parse({
      id: "task_1",
      workspaceId: "ws_1",
      prompt: "test",
      profile: "quick_fix",
      status: "done",
      worktreePath: null,
      branchName: null,
      runCount: 2,
      handoffCount: 1,
      createdAt: "2026-12-23T18:00:00.000Z",
      updatedAt: "2026-12-23T18:00:00.000Z"
    });
    expect(taskWithCounts.handoffCount).toBe(1);
  });
});
