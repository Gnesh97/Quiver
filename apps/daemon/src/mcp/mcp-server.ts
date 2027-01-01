import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { scrubSecretsAndPii } from "@acp/core";
import {
  CreateMemoryInputSchema,
  CreateSpecInputSchema,
  CreateTaskInputSchema,
  InboxItemSchema,
  InboxItemStatusSchema,
  MemoryKindSchema,
  ProposeCheckInputSchema,
  ProposeSkillInputSchema,
  RoutingOverrideSchema,
  RuntimeInfoSchema,
  SendChatMessageInputSchema,
  SkillNameSchema,
  SteerTaskInputSchema,
  TaskProfileIdSchema,
  UpdateChatSessionInputSchema,
  type CreateTaskInput,
  type Task,
  type Workspace,
  type WsServerMessage
} from "@acp/shared";
import type { DaemonRepository } from "../db/repository.js";
import { workerChoice } from "../orchestrator/model-choice.js";
import type { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import type { SkillPin } from "../db/skill-db.js";
import type { SkillInstaller } from "../skills/skill-install.js";
import type { SkillService } from "../skills/skill-service.js";
import type { SpecEngine } from "../spec/spec-engine.js";
import type { CheckProposalService } from "./check-proposals.js";
import { registerInspectTools, visiblePaths } from "./inspect-tools.js";
import { registerSkillTools } from "./skill-tools.js";
import { readTaskActivity, readTaskOutput } from "./task-read-tools.js";

export interface McpServerDeps {
  repo: DaemonRepository;
  dataDir: string;
  orchestrator: Pick<RunOrchestrator, "previewDryRun" | "startOrQueue" | "steerTask">;
  onBroadcast: (msg: WsServerMessage) => void;
  isReportTurn?: (chatSessionId: string) => boolean;
  attemptId?: (chatSessionId: string) => string | undefined;
  turnId?: (chatSessionId: string) => string | undefined;
  /** The skills of the chat message that is being answered. */
  turnSkills?: (chatSessionId: string) => SkillPin[];
  skills?: Pick<SkillService, "named">;
  installer?: Pick<SkillInstaller, "propose">;
  specEngine?: SpecEngine;
  checkProposals?: CheckProposalService;
}

// zod is not a daemon dependency, so tool inputs are composed from @acp/shared schemas.
const memoryFields = CreateMemoryInputSchema.shape;
const id = InboxItemSchema.shape.id;
const prompt = SendChatMessageInputSchema.shape.content;
const optionalFlag = UpdateChatSessionInputSchema.shape.autoWake;
const taskFields = CreateTaskInputSchema.shape;
const routingFields = {
  prompt,
  profile: TaskProfileIdSchema.optional(),
  membershipId: taskFields.membershipId,
  provider: taskFields.provider,
  override: RoutingOverrideSchema.strict().optional(),
  selection: taskFields.selection
};
const routingInput = SendChatMessageInputSchema.pick({}).extend(routingFields).strict();

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

// Errors thrown inside a tool handler are returned by the SDK as `isError` results.
function jsonResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

const scrub = (text: string) => scrubSecretsAndPii(text).text;

function isCurrentAttempt(deps: McpServerDeps, chatSessionId: string, attemptId?: string): boolean {
  return !deps.attemptId || (Boolean(attemptId) && attemptId === deps.attemptId(chatSessionId));
}

function requireTask(deps: McpServerDeps, workspaceId: string, taskId: string): Task {
  const task = deps.repo.getTask(taskId);
  if (!task || task.workspaceId !== workspaceId) throw new Error("Task not found in this workspace");
  return task;
}

function requireWorkspace(deps: McpServerDeps, workspaceId: string): Workspace {
  const workspace = deps.repo.getWorkspace(workspaceId);
  if (!workspace) throw new Error("Workspace not found");
  return workspace;
}

function scopedWorkerChoice(
  repo: DaemonRepository,
  workspaceId: string,
  chatSessionId: string,
  { selection, membershipId, provider, override }: Pick<CreateTaskInput, "selection" | "membershipId" | "provider" | "override">
) {
  const configured = workerChoice(repo, workspaceId, chatSessionId);
  const legacyRouting = membershipId || provider || override;
  if (configured.mode === "pinned") {
    if (legacyRouting || (selection && !isDeepStrictEqual(selection, configured))) {
      throw new Error("Use the Worker selection set for this chat.");
    }
    return configured;
  }
  if (selection && legacyRouting) throw new Error("Choose either a model selection or legacy routing options.");
  return legacyRouting ? undefined : selection ?? configured;
}

function registerMemoryTools(
  server: McpServer, deps: McpServerDeps, workspaceId: string, tools?: string[], requireAttempt?: () => void
): void {
  const listed = (name: string) => !tools || tools.includes(name);

  if (listed("memory_search")) server.registerTool(
    "memory_search",
    {
      title: "Search Workspace Memory",
      description: "Full-text search active project decisions, rules, error fixes, and notes.",
      inputSchema: {
        query: memoryFields.title.describe("Keywords to search in workspace memory"),
        kind: MemoryKindSchema.optional(),
        includeSuperseded: optionalFlag,
        limit: RuntimeInfoSchema.shape.pid.optional().describe("Maximum results (default 10, capped at 50)")
      },
      annotations: READ_ONLY
    },
    async ({ query, kind, includeSuperseded, limit }) => {
      requireAttempt?.();
      return jsonResult({
        items: deps.repo.searchMemoryItems(workspaceId, query, {
          kind,
          includeSuperseded,
          limit: Math.min(limit ?? 10, 50)
        })
      });
    }
  );

  if (listed("memory_add")) server.registerTool(
    "memory_add",
    {
      title: "Add Workspace Memory",
      description:
        "Persist an architectural decision, error-fix pair, rule, or note for this workspace. Secrets are scrubbed automatically.",
      inputSchema: {
        kind: MemoryKindSchema,
        title: memoryFields.title,
        content: memoryFields.content,
        tags: memoryFields.tags,
        sourceTaskId: id.optional()
      },
      annotations: WRITE
    },
    async ({ kind, title, content, tags, sourceTaskId }) => {
      requireAttempt?.();
      if (sourceTaskId) requireTask(deps, workspaceId, sourceTaskId);
      const item = deps.repo.createMemoryItem({
        workspaceId,
        kind,
        title: scrub(title),
        content: scrub(content),
        tags: tags.map(scrub),
        sourceTaskId: sourceTaskId ?? null
      });
      deps.onBroadcast({ kind: "memory.updated", item });
      return jsonResult({ item });
    }
  );

  if (listed("memory_supersede")) server.registerTool(
    "memory_supersede",
    {
      title: "Supersede Workspace Memory",
      description: "Replace an existing active memory item with a newer version while preserving audit history.",
      inputSchema: {
        oldId: id,
        title: memoryFields.title,
        content: memoryFields.content,
        kind: MemoryKindSchema.optional(),
        tags: memoryFields.tags
      },
      annotations: WRITE
    },
    async ({ oldId, title, content, kind, tags }) => {
      requireAttempt?.();
      if (deps.repo.getMemoryItem(oldId)?.workspaceId !== workspaceId) {
        throw new Error("Memory item not found in this workspace");
      }
      const { superseded, replacement } = deps.repo.supersedeMemoryItem(oldId, {
        kind,
        title: scrub(title),
        content: scrub(content),
        tags: tags.map(scrub)
      });
      deps.onBroadcast({ kind: "memory.updated", item: superseded });
      deps.onBroadcast({ kind: "memory.updated", item: replacement });
      return jsonResult({ superseded, replacement });
    }
  );
}

export function createWorkerMcpServer(deps: McpServerDeps, workspaceId: string, tools?: string[], runId?: string): McpServer {
  const server = new McpServer({ name: "acp-worker-mcp-server", version: "1.0.0" });
  registerMemoryTools(server, deps, workspaceId, tools);
  // `tools` limits the memory tools only: a run can always read its own skills.
  if (runId) registerSkillTools(server, deps, runId);
  return server;
}

export function createLeadMcpServer(deps: McpServerDeps, workspaceId: string, chatSessionId: string, attemptId?: string): McpServer {
  const server = new McpServer({ name: "acp-lead-mcp-server", version: "1.0.0" });
  const requireAttempt = () => {
    if (!isCurrentAttempt(deps, chatSessionId, attemptId)) throw new Error("This chat attempt is no longer active.");
  };
  // Worker evidence is untrusted text, so a report turn gets read-only tools.
  const report = deps.isReportTurn?.(chatSessionId) ?? false;
  registerMemoryTools(server, deps, workspaceId, report ? ["memory_search"] : undefined, requireAttempt);
  registerInspectTools(server, () => requireWorkspace(deps, workspaceId).rootPath, deps.dataDir, requireAttempt);

  server.registerTool("read_task_activity", {
    description: "Read the latest steps of a worker task. Defaults to 30 steps. Read a worker before you steer it.",
    inputSchema: { taskId: id, limit: RuntimeInfoSchema.shape.pid.max(100).optional() },
    annotations: READ_ONLY
  }, async ({ taskId, limit }) => {
    requireAttempt();
    return jsonResult(readTaskActivity(deps.repo, requireTask(deps, workspaceId, taskId), limit));
  });

  server.registerTool("read_task_output", {
    description: "Read the worker's last answer or assistant messages and any failure reason.",
    inputSchema: { taskId: id },
    annotations: READ_ONLY
  }, async ({ taskId }) => {
    requireAttempt();
    return jsonResult(readTaskOutput(deps.repo, requireTask(deps, workspaceId, taskId)));
  });

  const { checkProposals } = deps;
  if (!report && checkProposals) server.registerTool(
    "acp_propose_check",
    {
      title: "Propose a Workspace Check",
      description: "Suggest a command as separate arguments for the user to review and run in the workspace.",
      inputSchema: ProposeCheckInputSchema.strict(),
      annotations: WRITE
    },
    async (input) => {
      requireAttempt();
      return jsonResult({ check: checkProposals.propose(chatSessionId, workspaceId, input) });
    }
  );

  server.registerTool(
    "acp_preview_task",
    {
      title: "Preview Worker Task (Dry-Run)",
      description:
        "Compute deterministic 2D model/effort routing, fallback order, and context summary without starting a worker.",
      inputSchema: routingInput,
      annotations: READ_ONLY
    },
    async (input) => {
      requireAttempt();
      const selection = scopedWorkerChoice(deps.repo, workspaceId, chatSessionId, input);
      const preview = await deps.orchestrator.previewDryRun(
        requireWorkspace(deps, workspaceId), { ...input, chatSessionId, selection }, true
      );
      requireAttempt();
      return jsonResult(preview);
    }
  );

  if (!report) server.registerTool(
    "acp_dispatch_task",
    {
      title: "Dispatch Async Worker Task",
      description: 'Start an isolated git worktree worker task linked to this Lead Chat. Returns without waiting for it to finish. Use profile "report" for questions, analysis and reports that need no code change.',
      inputSchema: routingInput.extend({
        skipVerification: optionalFlag,
        skills: SkillNameSchema.array().max(10).optional()
          .describe("Names of available skills the worker must follow. The skills the user chose for this message are added by themselves.")
      }),
      annotations: WRITE
    },
    async ({ prompt: taskPrompt, skills: names = [], ...options }) => {
      requireAttempt();
      const workspace = requireWorkspace(deps, workspaceId);
      const dispatchTurnId = deps.turnId?.(chatSessionId);
      if (deps.attemptId && !dispatchTurnId) throw new Error("This chat turn is no longer active.");
      const skillNames = [...new Set(names)];
      // The key describes the tool request so later changes to Worker defaults do not alter a replay.
      const dispatchKey = dispatchTurnId ? createHash("sha256").update(JSON.stringify([
        taskPrompt, options.profile ?? "quick_fix", options.skipVerification ?? false,
        options.membershipId, options.provider, options.override, options.selection, [...skillNames].sort()
      ])).digest("hex") : undefined;
      const findDispatch = () => {
        const taskId = dispatchTurnId && dispatchKey && deps.repo.models.findDispatch(chatSessionId, dispatchTurnId, dispatchKey);
        return taskId ? requireTask(deps, workspaceId, taskId) : undefined;
      };
      const existing = findDispatch();
      if (existing) return jsonResult({ taskId: existing.id, status: existing.status });

      const pinnedSkills = deps.turnSkills?.(chatSessionId) ?? [];
      const others = skillNames.filter((name) => !pinnedSkills.some((skill) => skill.name === name));
      if (others.length && !deps.skills) throw new Error("Skills are not available");
      const skills = others.length ? await deps.skills!.named(others, workspace) : [];
      requireAttempt();
      const selection = scopedWorkerChoice(deps.repo, workspaceId, chatSessionId, options);
      // Worktree bootstrap can outlast the MCP call timeout, so reply once the task exists.
      // Later launch failures are recorded on the task by the orchestrator.
      const task = await new Promise<Task>((resolve, reject) => {
        deps.orchestrator
          .startOrQueue(workspace, taskPrompt, {
            ...options, selection, skills, pinnedSkills, chatSessionId, dispatchTurnId, dispatchKey,
            assertCanDispatch: requireAttempt, onCreated: resolve
          })
          .then((started) => resolve(started.task), reject);
      }).catch((error: unknown) => {
        // Concurrent calls can both reach task creation. The unique index keeps the winner.
        const winner = findDispatch();
        if (winner) return winner;
        throw error;
      });
      requireAttempt();
      return jsonResult({ taskId: task.id, status: task.status });
    }
  );

  if (!report) server.registerTool(
    "acp_steer_task",
    {
      title: "Steer Worker Task",
      description: "Guide a running worker or append an instruction to a queued task in this workspace. Queued tasks return a null runId.",
      inputSchema: { taskId: id, instruction: SteerTaskInputSchema.shape.instruction },
      annotations: WRITE
    },
    async ({ taskId, instruction }) => {
      requireAttempt();
      requireTask(deps, workspaceId, taskId);
      const steered = await deps.orchestrator.steerTask(taskId, instruction);
      requireAttempt();
      return jsonResult({ ok: true, ...steered });
    }
  );

  const { specEngine } = deps;
  if (!report && specEngine) server.registerTool(
    "acp_run_spec",
    {
      title: "Run Adversarial Spec",
      description:
        "Draft and challenge a feature spec with two read-only CLI passes. Returns without waiting; the user approves the result.",
      inputSchema: CreateSpecInputSchema.pick({ request: true, selection: true }).strict(),
      annotations: WRITE
    },
    async ({ request, selection: requested }) => {
      requireAttempt();
      const selection = scopedWorkerChoice(deps.repo, workspaceId, chatSessionId, { selection: requested });
      const spec = specEngine.start(requireWorkspace(deps, workspaceId), { request, chatSessionId, selection });
      return jsonResult({ specId: spec.id, status: spec.payload.status });
    }
  );

  // There is no tool that approves: only the user can, in the app.
  const { installer } = deps;
  if (!report && installer) server.registerTool(
    "acp_propose_skill",
    {
      title: "Propose a Skill From GitHub",
      description:
        "Download a skill from the GitHub link the user gave and show it to them. It is installed only if the user approves it in the app. " +
        "Without a link, ask the user for one; do not guess it.",
      inputSchema: { url: ProposeSkillInputSchema.shape.url.describe("Link to a skill folder or its SKILL.md on https://github.com/") },
      annotations: { ...WRITE, openWorldHint: true }
    },
    async ({ url }) => {
      requireAttempt();
      const { id: requestId, name, hasScripts } = await installer.propose(url, { workspaceId, chatSessionId });
      requireAttempt();
      return jsonResult({ requestId, name, hasScripts, note: "Waiting for the user to approve. Nothing is installed yet." });
    }
  );

  server.registerTool(
    "acp_get_evidence",
    {
      title: "Get Task Evidence Summary",
      description:
        "Fetch compact task status and latest Evidence Bundle (verify checks, cross-model audit, risky files). Never returns raw full logs.",
      inputSchema: { taskId: id },
      annotations: READ_ONLY
    },
    async ({ taskId }) => {
      requireAttempt();
      const task = requireTask(deps, workspaceId, taskId);
      const latest = deps.repo.listArtifactsByTask(taskId).at(-1);
      return jsonResult({
        task: {
          id: task.id,
          status: task.status,
          profile: task.profile,
          branchName: task.branchName,
          runCount: task.runCount,
          failureCode: task.failureCode,
          failureReason: task.failureReason,
          failureFiles: task.failureFiles && visiblePaths(requireWorkspace(deps, workspaceId).rootPath, deps.dataDir, task.failureFiles),
          failureFileCount: task.failureFileCount,
          provider: task.provider,
          accountId: task.accountId,
          accountLabel: task.accountLabel,
          model: task.model
        },
        evidence: latest
          ? { id: latest.id, kind: latest.kind, payload: latest.payload, createdAt: latest.createdAt }
          : null
      });
    }
  );

  server.registerTool("acp_list_tasks", {
    title: "List Workspace Tasks",
    description: "List up to 50 recently updated workspace tasks with short prompt summaries.",
    inputSchema: {},
    annotations: READ_ONLY
  }, async () => {
    requireAttempt();
    const tasks = deps.repo.listTasks()
      .filter((task) => task.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 50)
      .map(({ id, prompt, status, updatedAt, failureCode }) => ({
        id, title: scrub(prompt).slice(0, 120), status, updatedAt, failureCode
      }));
    return jsonResult({ tasks });
  });

  server.registerTool(
    "acp_list_inbox",
    {
      title: "List Workspace Inbox Items",
      description: "List Permission Bridge, circuit breaker, and verification failure approvals for this workspace.",
      inputSchema: { status: InboxItemStatusSchema.optional() },
      annotations: READ_ONLY
    },
    async ({ status }) => {
      requireAttempt();
      const taskIds = new Set(deps.repo.listTasks().filter((t) => t.workspaceId === workspaceId).map((t) => t.id));
      return jsonResult({ items: deps.repo.listInboxItems({ status }).filter((item) => taskIds.has(item.taskId)) });
    }
  );

  return server;
}

function badRequest(error: string): Response {
  return Response.json({ error }, { status: 400 });
}

export async function handleMcpHttpRequest(
  scope: "worker" | "lead",
  request: Request,
  deps: McpServerDeps
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const workspaceId = params.get("workspaceId");
  if (!workspaceId || !deps.repo.getWorkspace(workspaceId)) {
    return badRequest("Valid workspaceId query parameter required");
  }

  let server: McpServer;
  if (scope === "lead") {
    const chatSessionId = params.get("chatSessionId");
    if (!chatSessionId || deps.repo.getChatSession(chatSessionId)?.workspaceId !== workspaceId) {
      return badRequest("Valid chatSessionId query parameter required");
    }
    const attemptId = params.get("runId") ?? undefined;
    if (!isCurrentAttempt(deps, chatSessionId, attemptId)) {
      return Response.json({ error: "This chat attempt is no longer active." }, { status: 401 });
    }
    server = createLeadMcpServer(deps, workspaceId, chatSessionId, attemptId);
  } else {
    const runId = params.get("runId");
    const run = runId === null ? null : deps.repo.getTaskRun(runId);
    if (runId !== null && (!run || deps.repo.getTask(run.taskId)?.workspaceId !== workspaceId)) {
      return badRequest("Valid runId query parameter required");
    }
    // An empty `tools=` means no memory tools; only an absent parameter means all.
    server = createWorkerMcpServer(deps, workspaceId, params.get("tools")?.split(","), run?.id);
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
