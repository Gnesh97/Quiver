import { describe, expect, it } from "vitest";
import {
  promptCost,
  skillBudget,
  SKILL_BUDGET_LIMIT,
  SkillRefSchema,
  SteerTaskInputSchema,
  AdapterCapabilitiesSchema,
  EventSchema,
  DaemonConnectionInfoSchema,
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
  DEFAULT_DENY_PATHS,
  ArtifactSchema,
  ContextSummarySchema,
  ContinueModelInputSchema,
  CreateSpecInputSchema,
  AttachedFolderAccessSchema,
  AttachedFolderInputSchema,
  AttachedFolderSchema,
  CheckProposalSchema,
  MAX_VAULT_EDIT_BYTES,
  MAX_VAULT_EDITS,
  UpdateAttachedFoldersInputSchema,
  UpdateWorkspaceVaultInputSchema,
  VaultCliOutputSchema,
  VaultConfigSchema,
  VaultEditSchema,
  VaultSyncRecordSchema,
  CheckProposalStatusSchema,
  CreateTaskInputSchema,
  ProposeCheckInputSchema,
  EvidenceBundlePayloadSchema,
  EventTypeSchema,
  InboxItemSchema,
  PendingTurnSchema,
  PermissionModeSchema,
  QuotaNoticeViewSchema,
  ResolveInboxInputSchema,
  RoutingDecisionSchema,
  RoutingFileSchema,
  RoutingSignalsSchema,
  ChatMessageSchema,
  ChatSessionSchema,
  CreateChatSessionInputSchema,
  CreateMemoryInputSchema,
  MemoryItemSchema,
  SendChatMessageInputSchema,
  SupersedeMemoryInputSchema,
  UpdateChatSessionInputSchema,
  UpdateSelectionInputSchema,
  type AdapterMcpBridgeConfig,
  type AdapterResumeInput,
  type AdapterRunInput,
  SkillRegistrySchema,
  SpecAssumptionSchema,
  SpecTaskSchema
} from "./index.js";

describe("@acp/shared Phase 1B schemas", () => {
  it("validates .acp.yaml defaults and rejects escaping paths", () => {
    const cfg = AcpProjectConfigSchema.parse({ version: 1 });
    expect(cfg.bootstrap.link).toEqual([]);
    expect(cfg.bootstrap.copy).toEqual([]);
    expect(cfg.env.target).toBe(".env");
    expect(cfg.env.denyPaths).toEqual(DEFAULT_DENY_PATHS);
    expect(cfg.verify).toEqual({ build: [], lint: [], test: [] });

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
    expect(run.model).toBeNull();
    expect(run.effort).toBeNull();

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

    const runtime = DaemonConnectionInfoSchema.parse({
      port: 43120,
      token: "a".repeat(64),
      pid: 9001,
      startedAt: "2026-12-23T19:00:00.000Z"
    });
    expect(runtime.port).toBe(43120);
    expect(runtime.outdated).toBe(false);
    // runtime.json is readable by workers, so the token is not part of it.
    expect(RuntimeInfoSchema.parse(runtime)).not.toHaveProperty("token");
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
      DaemonConnectionInfoSchema.parse({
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
    expect(preview.routing).toBeNull();
    expect(preview.contextSummary).toBeNull();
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

describe("@acp/shared Phase 2 schemas", () => {
  const signals = {
    oracleStrength: 1,
    impactRadius: 2,
    dependencyDepth: 1,
    ambiguity: 0,
    contextSize: 2,
    reasons: ["Multiple files affected"]
  };

  it("validates routing configuration, matrix, and circuit breaker defaults", () => {
    const routing = RoutingFileSchema.parse({
      version: 1,
      tierModels: {
        "codex-cli": { fast: "gpt-6-luna", balanced: "gpt-6.2-sol", frontier: "gpt-6.3-astra" },
        "claude-code": { fast: "claude-sonnet-5-6", balanced: "claude-sonnet-5-6", frontier: "claude-opus-5-6" },
        "antigravity-cli": { fast: null, balanced: null, frontier: null }
      },
      matrix: [
        { maxScore: 3, tier: "fast", effort: "low" },
        { maxScore: 6, tier: "balanced", effort: "medium" },
        { maxScore: 8, tier: "balanced", effort: "high" },
        { maxScore: 10, tier: "frontier", effort: "high" }
      ]
    });
    expect(routing.contextTokenBudget).toBe(6000);
    expect(routing.circuitBreaker).toEqual({
      maxRepeatedErrors: 3, maxConsecutiveToolErrors: 4, maxDiffLines: 1500
    });
    expect(routing.matrix).toHaveLength(4);
    expect(routing.tierModels["antigravity-cli"]?.frontier).toBeNull();
    expect(RoutingFileSchema.safeParse({ ...routing, contextTokenBudget: 0 }).success).toBe(false);
    expect(RoutingFileSchema.safeParse({
      ...routing, circuitBreaker: { maxRepeatedErrors: 0 }
    }).success).toBe(false);
  });

  it("validates routing decisions, signal bounds and manual overrides", () => {
    const decision = {
      tier: "balanced",
      effort: "medium",
      model: "gpt-6.2-sol",
      score: 6,
      signals,
      rationale: ["Score within balanced tier"],
      overridden: false
    };
    expect(RoutingDecisionSchema.parse(decision)).toEqual(decision);
    expect(RoutingSignalsSchema.safeParse({ ...signals, ambiguity: 3 }).success).toBe(false);
    expect(RoutingSignalsSchema.safeParse({ ...signals, oracleStrength: 0.5 }).success).toBe(false);
    expect(RoutingDecisionSchema.safeParse({ ...decision, score: 11 }).success).toBe(false);
    expect(RoutingDecisionSchema.safeParse({ ...decision, effort: "extreme" }).success).toBe(false);

    const input = {
      workspaceId: "ws_1", prompt: "Fix tests",
      override: { tier: "frontier", effort: "xhigh", model: "custom" },
      skipVerification: true
    };
    expect(CreateTaskInputSchema.parse(input)).toMatchObject(input);
    expect(CreateTaskInputSchema.safeParse({
      ...input, override: { tier: "unknown" }
    }).success).toBe(false);

    const contextSummary = {
      filesIncluded: 3, totalTokensEstimate: 1000, budgetTokens: 6000,
      secretsMasked: 1, dedupedInstructions: ["AGENTS.md"], usedRipgrep: false
    };
    expect(ContextSummarySchema.parse(contextSummary)).toEqual(contextSummary);
    const preview = DryRunPreviewSchema.parse({
      workspaceId: "ws_1", profile: "quick_fix", selectedMembershipId: null,
      adapter: null, fallbackOrder: [], branchName: "acp/preview", dirtyRepo: false,
      capabilities: null, warnings: [], routing: decision, contextSummary
    });
    expect(preview.routing).toEqual(decision);
    expect(preview.contextSummary).toEqual(contextSummary);
  });

  it("validates verification commands with existing command constraints", () => {
    const cfg = AcpProjectConfigSchema.parse({
      version: 1, verify: { test: [{ command: "pnpm", args: ["test"] }] }
    });
    expect(cfg.verify).toEqual({
      build: [], lint: [], test: [{ command: "pnpm", args: ["test"], timeoutSec: 60 }]
    });
    expect(AcpProjectConfigSchema.safeParse({
      version: 1, verify: { build: Array(6).fill({ command: "pnpm" }) }
    }).success).toBe(false);
    expect(AcpProjectConfigSchema.safeParse({
      version: 1, verify: { lint: [{ command: "" }] }
    }).success).toBe(false);
  });

  it("validates inbox resolution, evidence bundles, and Phase 2 WS messages", () => {
    const now = "2026-12-23T19:00:00.000Z";
    const item = InboxItemSchema.parse({
      id: "inb_1", taskId: "task_1", runId: "run_1", kind: "permission",
      status: "pending", title: "Destructive command requested", detail: "rm -rf dist",
      payload: { command: "rm -rf dist" }, resolutionNote: null, createdAt: now, resolvedAt: null
    });
    expect(ResolveInboxInputSchema.parse({ decision: "approved", note: "Allowed" }))
      .toEqual({ decision: "approved", note: "Allowed" });
    expect(ResolveInboxInputSchema.safeParse({ decision: "pending" }).success).toBe(false);
    expect(InboxItemSchema.safeParse({ ...item, kind: "unknown" }).success).toBe(false);

    const payload = EvidenceBundlePayloadSchema.parse({
      checks: [{ name: "test", command: "pnpm test", ok: true, exitCode: 0, outputTail: "PASS", durationMs: 120 }],
      audit: {
        reviewerMembershipId: "claude-primary", reviewerAdapter: "claude-code",
        sameMembershipFallback: false, summary: "Review complete",
        findings: [{ severity: "low", filePath: "src/auth.ts", summary: "Check input handling" }]
      },
      riskyFiles: ["src/auth.ts"], diffLineCount: 42
    });
    expect(EvidenceBundlePayloadSchema.safeParse({ ...payload, audit: null }).success).toBe(true);
    expect(EvidenceBundlePayloadSchema.safeParse({
      ...payload, checks: [{ ...payload.checks[0], name: "deploy" }]
    }).success).toBe(false);
    const artifact = ArtifactSchema.parse({
      id: "art_1", workspaceId: "ws_1", taskId: "task_1", runId: null, kind: "evidence_bundle",
      title: "Evidence Bundle", payload, createdAt: now
    });
    expect(WsServerMessageSchema.parse({ kind: "inbox.updated", item })).toEqual({ kind: "inbox.updated", item });
    expect(WsServerMessageSchema.parse({ kind: "artifact.created", artifact })).toEqual({ kind: "artifact.created", artifact });
    for (const type of ["routing.selected", "context.compiled", "inbox.created", "inbox.resolved", "circuit.tripped", "verification.completed"]) {
      expect(EventTypeSchema.parse(type)).toBe(type);
    }
  });
});

describe("@acp/shared Phase 3A schemas", () => {
  const now = "2026-12-24T06:00:00.000Z";
  const item = {
    id: "mem_1", workspaceId: "ws_1", kind: "decision", title: "Use WAL mode",
    content: "Single sync SQLite connection with WAL mode.", tags: ["sqlite"],
    status: "active", createdAt: now, updatedAt: now
  };
  const session = {
    id: "chat_1", workspaceId: "ws_1", title: "Auth refactor", status: "idle", createdAt: now, updatedAt: now
  };

  it("validates memory items and applies defaults", () => {
    expect(MemoryItemSchema.parse(item)).toEqual({ ...item, supersededBy: null, sourceTaskId: null });
    expect(MemoryItemSchema.safeParse({ ...item, kind: "todo" }).success).toBe(false);
    expect(MemoryItemSchema.safeParse({ ...item, status: "deleted" }).success).toBe(false);
  });

  it("trims and bounds memory create and supersede inputs", () => {
    const input = { kind: "rule", title: "  T  ", content: "  C  " };
    expect(CreateMemoryInputSchema.parse(input)).toEqual({ kind: "rule", title: "T", content: "C", tags: [] });
    expect(SupersedeMemoryInputSchema.parse({ title: "T", content: "C" })).toEqual({ title: "T", content: "C", tags: [] });
    for (const bad of [
      { title: "   " }, { title: "x".repeat(201) }, { content: "x".repeat(8001) },
      { tags: Array(21).fill("t") }, { tags: ["x".repeat(41)] }
    ]) {
      expect(CreateMemoryInputSchema.safeParse({ ...input, ...bad }).success).toBe(false);
      expect(SupersedeMemoryInputSchema.safeParse({ ...input, ...bad }).success).toBe(false);
    }
  });

  it("validates chat sessions, messages, and chat inputs", () => {
    expect(ChatSessionSchema.parse(session)).toEqual({
      ...session, membershipId: null, adapter: null, model: null, effort: null,
      externalSessionId: null, autoWake: false, branchedFromChatId: null
    });
    expect(ChatSessionSchema.safeParse({ ...session, status: "done" }).success).toBe(false);
    const message = { id: "msg_1", chatSessionId: "chat_1", role: "assistant", content: "", createdAt: now };
    expect(ChatMessageSchema.parse(message)).toEqual({ ...message, linkedTaskIds: [], membershipId: null });
    expect(ChatMessageSchema.safeParse({ ...message, role: "tool" }).success).toBe(false);
    expect(CreateChatSessionInputSchema.parse({})).toEqual({ title: "New Chat", autoWake: false });
    expect(UpdateChatSessionInputSchema.parse({})).toEqual({});
    expect(UpdateChatSessionInputSchema.safeParse({ title: "  " }).success).toBe(false);
    expect(SendChatMessageInputSchema.safeParse({ content: "   " }).success).toBe(false);
    expect(SendChatMessageInputSchema.safeParse({ content: "x".repeat(8001) }).success).toBe(false);
  });

  it("carries a waiting message of at most 8000 characters", () => {
    const queued = { content: "next" };
    expect(ChatSessionSchema.parse({ ...session, queued })).toHaveProperty("queued", queued);
    expect(ChatSessionSchema.safeParse({ ...session, queued: { content: "x".repeat(8001) } }).success).toBe(false);
  });

  it("carries the pending pause ID when a chat is awaiting a model", () => {
    expect(ChatSessionSchema.parse({ ...session, status: "awaiting_model", pauseId: "pause_1" }))
      .toHaveProperty("pauseId", "pause_1");
    expect(ChatSessionSchema.safeParse({ ...session, status: "awaiting_model", pauseId: "" }).success).toBe(false);
  });

  it("carries chatSessionId on tasks", () => {
    const task = {
      id: "task_1", workspaceId: "ws_1", prompt: "x", status: "queued",
      worktreePath: null, branchName: null, createdAt: now, updatedAt: now
    };
    expect(TaskSchema.parse(task).chatSessionId).toBeNull();
    expect(TaskSchema.parse({ ...task, chatSessionId: "chat_1" }).chatSessionId).toBe("chat_1");
    const input = { workspaceId: "ws_1", prompt: "x" };
    expect(CreateTaskInputSchema.parse(input).chatSessionId).toBeUndefined();
    expect(CreateTaskInputSchema.parse({ ...input, chatSessionId: "chat_1" }).chatSessionId).toBe("chat_1");
    expect(CreateTaskInputSchema.safeParse({ ...input, chatSessionId: " " }).success).toBe(false);
    expect(CreateSpecInputSchema.parse({ request: "x", chatSessionId: "chat_1" }).chatSessionId).toBe("chat_1");
    expect(CreateSpecInputSchema.safeParse({ request: "x", chatSessionId: " " }).success).toBe(false);
  });

  it("accepts new event types and WS message variants", () => {
    for (const type of [
      "memory.added", "memory.superseded", "chat.turn.started",
      "chat.turn.completed", "chat.handoff", "chat.autowake"
    ]) {
      expect(EventTypeSchema.parse(type)).toBe(type);
    }
    const messages = [
      { kind: "memory.updated", item: MemoryItemSchema.parse(item) },
      { kind: "chat.session.updated", session: ChatSessionSchema.parse(session) },
      {
        kind: "chat.message.created",
        message: ChatMessageSchema.parse({ id: "m", chatSessionId: "chat_1", role: "user", content: "hi", createdAt: now })
      },
      { kind: "chat.chunk", chatSessionId: "chat_1", text: "hi" }
    ];
    for (const message of messages) {
      expect(WsServerMessageSchema.parse(message)).toEqual(message);
    }
  });

  it("types MCP bridge injection on adapter run and resume inputs", () => {
    const mcpBridge: AdapterMcpBridgeConfig = { serverName: "acp", command: "node", args: [], env: {} };
    const run: AdapterRunInput = { cwd: ".", prompt: "p", mcpConfigFile: "mcp.json", mcpBridge };
    const resume: AdapterResumeInput = { ...run, sessionId: "s" };
    expect(resume.mcpBridge).toBe(mcpBridge);
  });
});

describe("Phase 3B schemas", () => {
  it("forces red flags on contradictions and defaults new task fields", () => {
    const a = SpecAssumptionSchema.parse({ id: "a1", kind: "contradiction", statement: "x", severity: "low" });
    expect(a.redFlag).toBe(true);
    expect(SpecAssumptionSchema.parse({ id: "a2", kind: "assumption", statement: "x", severity: "high" }).redFlag).toBe(false);
    expect(SpecTaskSchema.parse({ key: "api", title: "API", prompt: "p" }))
      .toMatchObject({ files: [], dependsOn: [], profile: "spec_feature" });
    expect(SpecTaskSchema.safeParse({ key: "api", title: "t", prompt: "p", files: ["../x"] }).success).toBe(false);
    expect(SkillRegistrySchema.parse({ version: 1, skills: [], mcpTools: { quick_fix: ["memory_add"] } }).maxSkills).toBe(3);
  });
});

// These held with zod 3; zod 4 changed each of them by default, and existing files depend on them.
describe("files written for zod 3 keep their meaning", () => {
  it("fills the defaults inside omitted and empty sections", () => {
    const config = AcpProjectConfigSchema.parse({ version: 1, env: {} });
    expect(config.bootstrap).toEqual({ link: [], copy: [], prepareCommands: [], cleanupCommands: [] });
    expect(config.env).toEqual({ template: null, target: ".env", overrides: {}, denyPaths: DEFAULT_DENY_PATHS });
    expect(config.env.denyPaths).not.toBe(DEFAULT_DENY_PATHS);
    expect(config.verify).toEqual({ build: [], lint: [], test: [] });
    const routing = RoutingFileSchema.parse({ version: 1, tierModels: {}, matrix: [{ maxScore: 10, tier: "fast", effort: "low" }] });
    expect(routing.circuitBreaker).toEqual({ maxRepeatedErrors: 3, maxConsecutiveToolErrors: 4, maxDiffLines: 1500 });
  });

  it("lets mcpTools list only some profiles", () => {
    const registry = SkillRegistrySchema.parse({ version: 1, skills: [], mcpTools: { cross_review: ["memory_search"] } });
    expect(registry.mcpTools).toEqual({ cross_review: ["memory_search"] });
    expect(SkillRegistrySchema.safeParse({ version: 1, skills: [], mcpTools: { nope: [] } }).success).toBe(false);
  });

  it("accepts very large limits, and still no fractions", () => {
    const file = (windowLimit: number) => ({
      version: 1,
      memberships: [{ id: "a", adapter: "codex-cli", label: "A", binary: "codex", priority: 1, windowLimit }],
      errorRules: {}
    });
    expect(ProvidersFileSchema.safeParse(file(1e20)).success).toBe(true);
    expect(ProvidersFileSchema.safeParse(file(1.5)).success).toBe(false);
    // The state sent to the app carries the same numbers.
    const { priority, concurrencyLimit, windowLimit } = ProviderStateSchema.shape;
    for (const field of [priority, concurrencyLimit, windowLimit]) expect(field.safeParse(1e20).success).toBe(true);
  });
});

describe("checkpoint and conflict schemas", () => {
  it("defaults parentCheckpointId to null", () => {
    const now = new Date().toISOString();
    const task = TaskSchema.parse({ id: "task_1", workspaceId: "ws_1", prompt: "p", status: "queued",
      worktreePath: null, branchName: null, createdAt: now, updatedAt: now });
    expect(task.parentCheckpointId).toBeNull();
  });

  it("parses a rebase.status message with a null status", () => {
    const message = { kind: "rebase.status", taskId: "task_1", status: null };
    expect(WsServerMessageSchema.parse(message)).toEqual(message);
  });
});

describe("@acp/shared skills", () => {
  it("counts quotes and backslashes twice", () => {
    expect(promptCost('a"b\\c')).toBe(7);
    const prefix = TASK_PROFILES.quick_fix.promptPrefix;
    const budget = skillBudget({ profile: "quick_fix", task: '"\\', skills: [{ cost: 10 }, { cost: 5 }] });
    expect(budget).toEqual({ used: promptCost(prefix) + 19, limit: 23_500, over: false });
    const room = SKILL_BUDGET_LIMIT - promptCost(prefix);
    expect(skillBudget({ profile: "quick_fix", task: "", skills: [{ cost: room }] }).over).toBe(false);
    expect(skillBudget({ profile: "quick_fix", task: "", skills: [{ cost: room + 1 }] }).over).toBe(true);
  });

  it("refuses an unknown skill scope", () => {
    expect(SkillRefSchema.safeParse({ scope: "global", name: "bug-fix" }).success).toBe(true);
    expect(SkillRefSchema.safeParse({ scope: "team", name: "bug-fix" }).success).toBe(false);
    for (const name of ["Bug Fix", "con", "com1", "-a", "a".repeat(65)]) {
      expect(SkillRefSchema.safeParse({ scope: "global", name }).success).toBe(false);
    }
  });
});

describe("chosen skills", () => {
  it("drops a skill that is chosen twice", () => {
    const a = { scope: "global" as const, name: "a" };
    const b = { scope: "project" as const, name: "a" };
    expect(SteerTaskInputSchema.parse({ instruction: "go", skills: [a, b, a] }).skills).toEqual([a, b]);
  });
});

describe("model selections", () => {
  const primary = { accountId: "one", model: "gpt-6-luna", reasoningEffort: "high" } as const;
  const choice = { mode: "pinned", primary, fallback: null } as const;
  const task = { workspaceId: "ws", prompt: "Test" };

  it("rejects partial picks, nested backups and backups on Auto", () => {
    for (const selection of [
      { ...choice, primary: { ...primary, model: "" } },
      { ...choice, primary: { ...primary, reasoningEffort: undefined } },
      { ...choice, fallback: { ...primary, accountId: "two", fallback: primary } },
      { ...choice, fallback: { ...primary, model: "gpt-6.2-sol" } },
      { mode: "auto", fallback: primary }
    ]) expect(CreateTaskInputSchema.safeParse({ ...task, selection }).success).toBe(false);
  });

  it("distinguishes explicit Auto from inheritance and rejects competing legacy inputs", () => {
    expect(CreateTaskInputSchema.parse(task)).not.toHaveProperty("selection");
    expect(CreateTaskInputSchema.parse({ ...task, selection: { mode: "auto" } })).toHaveProperty("selection.mode", "auto");
    for (const legacy of [{ membershipId: "one" }, { provider: "codex-cli" }, { override: { tier: "fast" } }]) {
      expect(CreateTaskInputSchema.safeParse({ ...task, selection: choice, ...legacy }).success).toBe(false);
    }
    const chat = { leadSelection: choice, workerSelection: { mode: "auto" } };
    expect(CreateChatSessionInputSchema.parse(chat)).toMatchObject(chat);
    expect(UpdateChatSessionInputSchema.safeParse({ ...chat, revision: 0, membershipId: "one" }).success).toBe(false);
    expect(SteerTaskInputSchema.parse({ instruction: "go", selection: choice })).toHaveProperty("selection", choice);
  });
});

describe("model selection updates and quota pauses", () => {
  const selection = { mode: "auto" };

  it("requires a revision for chat selection changes and preserves legacy patches", () => {
    const legacyPatch = { title: "Renamed", membershipId: "one", autoWake: true };
    expect(UpdateChatSessionInputSchema.parse(legacyPatch)).toEqual(legacyPatch);
    for (const change of [{ leadSelection: selection }, { workerSelection: selection }]) {
      expect(UpdateChatSessionInputSchema.safeParse(change).success).toBe(false);
      expect(UpdateChatSessionInputSchema.safeParse({ ...change, revision: -1 }).success).toBe(false);
      const patch = { ...change, revision: 0 };
      expect(UpdateChatSessionInputSchema.parse(patch)).toEqual(patch);
    }
  });

  it("requires a selection and expected revision when changing a task or spec selection", () => {
    const patch = { selection, revision: 0 };
    expect(UpdateSelectionInputSchema.parse(patch)).toEqual(patch);
    for (const invalid of [{ selection }, { revision: 0 }, { selection, revision: 1.5 }]) {
      expect(UpdateSelectionInputSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("requires a choice to continue a quota pause", () => {
    const request = { pauseId: "pause_1", selection, revision: 2 };
    expect(ContinueModelInputSchema.parse(request)).toEqual(request);
    for (const invalid of [
      { ...request, selection: undefined }, { ...request, pauseId: "" }, { ...request, revision: undefined }
    ]) {
      expect(ContinueModelInputSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("round trips the process identity of an interrupted chat attempt", () => {
    const turn = { pauseId: "pause_1", messageId: "msg_1", reportTaskId: null, dispatchedTaskIds: [], skills: [] };
    expect(PendingTurnSchema.parse(turn)).toEqual(turn);
    expect(PendingTurnSchema.parse({ ...turn, attemptPid: 123 })).toEqual({ ...turn, attemptPid: 123 });
    const identity = { ...turn, attemptPid: 123, attemptStartedAt: 1_800_000_000_000 };
    expect(PendingTurnSchema.parse(identity)).toEqual(identity);
    expect(PendingTurnSchema.safeParse({ ...turn, attemptPid: 0 }).success).toBe(false);
  });

  it("validates notice views and broadcasts them as flat WebSocket messages", () => {
    const notice = {
      id: "notice_1", accountId: "one", window: "local", endsAt: "2026-12-24T06:00:00.000Z", revision: 2
    };
    for (const status of ["warning", "dismissed", "cleared"]) {
      const view = { ...notice, status };
      expect(QuotaNoticeViewSchema.parse(view)).toEqual(view);
      const message = { kind: "quota.notice.updated", ...view };
      expect(WsServerMessageSchema.parse(message)).toEqual(message);
    }
    expect(QuotaNoticeViewSchema.safeParse({ ...notice, status: "exhausted" }).success).toBe(false);
    expect(WsServerMessageSchema.safeParse({ kind: "quota.notice.updated", notice }).success).toBe(false);
  });
});

it("rejects unsupported model efforts on new requests before account lookup", () => {
  const target = { accountId: "one", model: "gpt-6-luna", reasoningEffort: "max" };
  const selection = { mode: "pinned", primary: target, fallback: null };
  expect(CreateTaskInputSchema.safeParse({ workspaceId: "ws", prompt: "check", selection }).success).toBe(false);
  expect(UpdateChatSessionInputSchema.safeParse({ leadSelection: selection, revision: 0 }).success).toBe(false);
  expect(SteerTaskInputSchema.safeParse({ instruction: "check", selection }).success).toBe(false);
});

describe("permission modes", () => {
  it("validates permissionMode values and switchToFullAuto on inbox resolution", () => {
    for (const mode of ["ask", "auto_edit", "full_auto"]) {
      expect(PermissionModeSchema.parse(mode)).toBe(mode);
      expect(CreateTaskInputSchema.parse({ workspaceId: "ws", prompt: "fix", permissionMode: mode }).permissionMode).toBe(mode);
    }
    expect(CreateTaskInputSchema.parse({ workspaceId: "ws", prompt: "fix" }).permissionMode).toBeUndefined();
    expect(PermissionModeSchema.safeParse("bypass").success).toBe(false);
    expect(CreateTaskInputSchema.safeParse({ workspaceId: "ws", prompt: "fix", permissionMode: "bypass" }).success).toBe(false);
    expect(ResolveInboxInputSchema.parse({ decision: "approved", switchToFullAuto: true }).switchToFullAuto).toBe(true);
    expect(ResolveInboxInputSchema.parse({ decision: "approved" }).switchToFullAuto).toBeUndefined();
    expect(ResolveInboxInputSchema.safeParse({ decision: "approved", switchToFullAuto: "yes" }).success).toBe(false);
  });
});

describe("lead chat check proposals", () => {
  it("validates check proposals, input bounds, and chat.check.updated messages", () => {
    const check = {
      id: "chk_1",
      chatSessionId: "chat_1",
      workspaceId: "ws_1",
      command: ["pnpm", "test"],
      reason: "Check whether existing tests pass.",
      status: "pending",
      exitCode: null,
      output: null,
      createdAt: "2026-12-29T09:00:00.000Z",
      resolvedAt: null
    };
    for (const status of ["pending", "running", "completed", "failed", "dismissed"]) {
      expect(CheckProposalStatusSchema.parse(status)).toBe(status);
      const parsed = CheckProposalSchema.parse({ ...check, status });
      expect(WsServerMessageSchema.parse({ kind: "chat.check.updated", check: parsed })).toEqual({
        kind: "chat.check.updated", check: parsed
      });
    }
    expect(ProposeCheckInputSchema.parse({ command: [" git ", "status"], reason: " Inspect changes " })).toEqual({
      command: ["git", "status"], reason: "Inspect changes"
    });
    expect(ProposeCheckInputSchema.parse({ command: [" rg ", "  enabled:", ""], reason: " Find indented " })).toEqual({
      command: ["rg", "  enabled:", ""], reason: "Find indented"
    });
    expect(ProposeCheckInputSchema.safeParse({ command: ["   ", "status"], reason: "blank exe" }).success).toBe(false);
    expect(ProposeCheckInputSchema.safeParse({ command: [], reason: "empty" }).success).toBe(false);
    expect(ProposeCheckInputSchema.safeParse({ command: Array(21).fill("x"), reason: "too many" }).success).toBe(false);
  });
});

describe("attached folders", () => {
  it("defaults access to read-only, bounds count, and accepts workspace.updated WS messages", () => {
    expect(AttachedFolderAccessSchema.parse("read-only")).toBe("read-only");
    expect(AttachedFolderAccessSchema.parse("read-write")).toBe("read-write");
    expect(AttachedFolderAccessSchema.safeParse("admin").success).toBe(false);
    expect(AttachedFolderInputSchema.parse({ path: " D:\\docs " })).toEqual({
      path: "D:\\docs", access: "read-only"
    });
    const folder = AttachedFolderSchema.parse({ id: "f1", path: "D:\\docs", label: "Docs" });
    expect(folder.access).toBe("read-only");
    expect(UpdateAttachedFoldersInputSchema.safeParse({
      folders: Array.from({ length: 13 }, (_, i) => ({ path: `/tmp/d${i}` }))
    }).success).toBe(false);
    const workspace = WorkspaceSchema.parse({
      id: "ws_1",
      name: "demo",
      rootPath: "C:\\repo",
      createdAt: "2026-12-29T10:00:00.000Z",
      updatedAt: "2026-12-29T10:00:00.000Z"
    });
    expect(workspace.attachedFolders).toEqual([]);
    expect(WsServerMessageSchema.parse({ kind: "workspace.updated", workspace })).toEqual({
      kind: "workspace.updated", workspace
    });
    const run: AdapterRunInput = { cwd: ".", prompt: "p", writableDirs: ["C:\\docs"] };
    const resume: AdapterResumeInput = { ...run, sessionId: "s" };
    expect(resume.writableDirs).toEqual(["C:\\docs"]);
  });
});

describe("vault sync schemas", () => {
  it("defaults vault config safely, blocks delete edits, and bounds sizes", () => {
    const config = VaultConfigSchema.parse({});
    expect(config).toEqual({
      version: 1,
      rootPath: null,
      sharedFolders: [],
      mode: "preview",
      autoQueueOnDone: false,
      commitChanges: true,
      selection: { mode: "auto" }
    });
    expect(UpdateWorkspaceVaultInputSchema.parse({ vaultSubpath: "🏰 300-Projects/app" })).toEqual({
      vaultSubpath: "🏰 300-Projects/app"
    });
    expect(UpdateWorkspaceVaultInputSchema.safeParse({ vaultSubpath: "../escape" }).success).toBe(false);
    expect(VaultEditSchema.safeParse({
      relPath: "note.md", action: "delete", summary: "remove", content: ""
    }).success).toBe(false);
    expect(VaultCliOutputSchema.safeParse({
      summary: "too many",
      edits: Array.from({ length: MAX_VAULT_EDITS + 1 }, (_, i) => ({
        relPath: `n${i}.md`, action: "create", summary: "add", content: "x"
      }))
    }).success).toBe(false);
    expect(VaultCliOutputSchema.safeParse({
      summary: "too big",
      edits: [{ relPath: "big.md", action: "create", summary: "big", content: "a".repeat(MAX_VAULT_EDIT_BYTES + 1) }]
    }).success).toBe(false);
    const workspace = WorkspaceSchema.parse({
      id: "ws_1",
      name: "demo",
      rootPath: "C:\\repo",
      createdAt: "2026-12-29T10:00:00.000Z",
      updatedAt: "2026-12-29T10:00:00.000Z"
    });
    expect(workspace.vaultSubpath).toBeNull();
    const sync = VaultSyncRecordSchema.parse({
      id: "vs_1",
      workspaceId: "ws_1",
      status: "pending_review",
      mode: "preview",
      vaultSubpath: "🏰 300-Projects/app",
      summary: "Update notes",
      createdAt: "2026-12-29T10:00:00.000Z",
      updatedAt: "2026-12-29T10:00:00.000Z"
    });
    expect(WsServerMessageSchema.parse({ kind: "vault.config.updated", config })).toEqual({
      kind: "vault.config.updated", config
    });
    expect(WsServerMessageSchema.parse({ kind: "vault.sync.updated", sync })).toEqual({
      kind: "vault.sync.updated", sync
    });
    expect(VaultSyncRecordSchema.parse({ ...sync, status: "applying" }).status).toBe("applying");
    // 4-byte emoji exceeds byte limit even though UTF-16 length is well below MAX_VAULT_EDIT_BYTES
    const emojiOverflow = "🏰".repeat(Math.floor(MAX_VAULT_EDIT_BYTES / 4) + 1);
    expect(emojiOverflow.length).toBeLessThan(MAX_VAULT_EDIT_BYTES);
    expect(VaultCliOutputSchema.safeParse({
      summary: "multibyte",
      edits: [{ relPath: "emoji.md", action: "create", summary: "add", content: emojiOverflow }]
    }).success).toBe(false);
    // 2-byte Turkish chars just under limit must pass
    const turkishOk = "ğ".repeat(Math.floor(MAX_VAULT_EDIT_BYTES / 2));
    expect(VaultCliOutputSchema.safeParse({
      summary: "turkish",
      edits: [{ relPath: "tr.md", action: "create", summary: "add", content: turkishOk }]
    }).success).toBe(true);
  });
});
