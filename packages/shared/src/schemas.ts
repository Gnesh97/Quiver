import { z } from "zod";

export const WorkspaceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  rootPath: z.string().min(1),
  mainBranch: z.string().min(1).default("main"),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

export const CreateWorkspaceInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  rootPath: z.string().trim().min(1),
  mainBranch: z.string().trim().min(1).optional()
});
export type CreateWorkspaceInput = z.infer<typeof CreateWorkspaceInputSchema>;

export const TaskStatusSchema = z.enum([
  "queued",
  "running",
  "needs_approval",
  "verifying",
  "ready_to_merge",
  "done",
  "failed"
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  prompt: z.string().min(1),
  status: TaskStatusSchema,
  worktreePath: z.string().nullable(),
  branchName: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type Task = z.infer<typeof TaskSchema>;

export const CreateTaskInputSchema = z.object({
  workspaceId: z.string().min(1),
  prompt: z.string().trim().min(1),
  provider: z.string().trim().min(1).default("codex-cli")
});
export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;

export const TaskRunStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "stopped",
  "reconciled"
]);
export type TaskRunStatus = z.infer<typeof TaskRunStatusSchema>;

export const TaskRunSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  provider: z.string().min(1),
  status: TaskRunStatusSchema,
  pid: z.number().int().positive().nullable(),
  logPath: z.string().min(1),
  exitCode: z.number().int().nullable(),
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime().nullable()
});
export type TaskRun = z.infer<typeof TaskRunSchema>;

export const EventTypeSchema = z.enum([
  "task.status",
  "run.started",
  "run.output",
  "run.tool",
  "run.error",
  "run.exited",
  "run.stopped",
  "run.reconciled"
]);
export type EventType = z.infer<typeof EventTypeSchema>;

export const EventSchema = z.object({
  id: z.number().int().nonnegative(),
  taskId: z.string().min(1),
  runId: z.string().nullable(),
  type: EventTypeSchema,
  payload: z.record(z.unknown()),
  logOffset: z.number().int().nonnegative().nullable(),
  createdAt: z.string().datetime()
});
export type Event = z.infer<typeof EventSchema>;

export const AdapterCapabilitiesSchema = z.object({
  supportsJsonStream: z.boolean(),
  supportsMidFlightSteering: z.boolean(),
  supportsSessionResume: z.boolean(),
  supportsMcpInjection: z.boolean(),
  supportsEffortFlag: z.boolean(),
  supportsApprovalHook: z.boolean()
});
export type AdapterCapabilities = z.infer<typeof AdapterCapabilitiesSchema>;

export const RuntimeInfoSchema = z.object({
  port: z.number().int().min(1).max(65535),
  token: z.string().min(32),
  pid: z.number().int().positive(),
  startedAt: z.string().datetime()
});
export type RuntimeInfo = z.infer<typeof RuntimeInfoSchema>;

export const WsServerMessageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("event"), event: EventSchema }),
  z.object({ kind: z.literal("task.updated"), task: TaskSchema }),
  z.object({
    kind: z.literal("run.chunk"),
    taskId: z.string(),
    runId: z.string(),
    stream: z.enum(["stdout", "stderr"]),
    line: z.string(),
    offset: z.number().int().nonnegative()
  })
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;
