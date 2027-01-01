import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  AcpProjectConfigSchema,
  initialSelectionState,
  isNpmNoTestStub,
  MAX_PROMPT_CHARS,
  PermissionModeSchema,
  PLAIN_WORD,
  promptCost,
  skillBudget,
  TASK_PROFILES,
  type AcpProjectConfig,
  type AdapterMcpBridgeConfig,
  type AdapterContract,
  type Artifact,
  type ContextSummary,
  type DiffComment,
  type DeleteInput,
  type DryRunPreview,
  type EffortLevel,
  type ErrorRules,
  type EvidenceBundlePayload,
  type EventType,
  type InboxItem,
  type ModelSelection,
  type ModelTarget,
  type ModelTier,
  type ParsedAdapterEvent,
  type PermissionMode,
  type ProviderMembershipConfig,
  type ResolveInboxInput,
  type RewindInput,
  type RoutingDecision,
  type RoutingOverride,
  type SelectionState,
  type SkillRef,
  type SkillRegistry,
  type Task,
  TASK_FAILURE_REASONS,
  type TaskFailure,
  type TaskContinuation,
  type TaskProfileId,
  type TaskRun,
  type UpdateSelectionInput,
  type Workspace,
  type WsServerMessage
} from "@acp/shared";
import { buildCliSettingsPayload, EFFORT_ORDER, getAdapter } from "@acp/adapters";
import {
  allocatePortBlock,
  buildTaskEnv,
  bySkillScope,
  classifyEscalation,
  collectAttachedDeniedPaths,
  fitAttachedFoldersForArgv,
  MAX_ATTACHED_DIR_CHARS,
  compileContext,
  computeRoutingSignals,
  formatAttachedFoldersPrompt,
  isProcessAlive,
  killLeftovers,
  killProcessTree,
  loadAcpConfig,
  removeFolder,
  resolveActiveAttachedFolders,
  resolveExecutable,
  loadSkillRegistry,
  routeTask2D,
  scrubSecretsAndPii,
  selectedBlock,
  selectMcpTools,
  selectSkills,
  spawnProcess,
  verifyCommitExists,
  WorktreeBootstrapManager,
  worktreeTree,
  type RoutingConfigLoader,
  type WorktreeManager
} from "@acp/core";
import { scopeMcpToken } from "../server/auth-middleware.js";
import type { DaemonRepository } from "../db/repository.js";
import type { SkillPin } from "../db/skill-db.js";
import { recordSkillUse, skillsReadByEvent } from "../mcp/skill-tools.js";
import { daemonPrivatePaths, START_CONFIG_SUFFIX } from "../paths.js";
import { quotaObserver } from "../quota/observer.js";
import type { FrozenSkill, SkillCatalog, SkillService } from "../skills/skill-service.js";
import { JsonlLogWriter } from "../storage/jsonl-logger.js";
import { attachmentArgvCost, expandAttachmentRefs } from "../storage/attachments.js";
import { visiblePaths } from "../mcp/inspect-tools.js";
import { buildCleanHandoffPrompt, CUT_MARK, fit, roomBefore } from "./clean-handoff.js";
import { buildDiffCommentPrompt, commentFits, type CommentText } from "./diff-comment-prompt.js";
import { taskDiffBase } from "./diff-summary.js";
import type { Playbooks } from "./playbooks.js";
import { checkpointExclude, type Checkpoints } from "./checkpoints.js";
import { activated, pickModel, validateStoredSelection, workerChoice } from "./model-choice.js";
import { accountEnv, profileHomeOf, type ProviderPool } from "./provider-pool.js";
import { CircuitBreaker, detectCriticalActions } from "./circuit-breaker.js";
import { checkStamp } from "./prepare-branch.js";
import { taskUpdateBase } from "./rebase-watcher.js";
import { blocksMerge, clampCliPrompt, type VerificationGate } from "./verification-gate.js";

export { clampCliPrompt } from "./verification-gate.js";

const MAX_RECENT_LINES = 25;
const MAX_RECENT_ERROR_LINES = 10;
const DEFAULT_ADAPTER_ID = "codex-cli";
const FOLLOW_UP_PROMPT_SUFFIX = ".follow-up";
/** How long a merged task keeps its restore points. */
const MERGED_CHECKPOINT_DAYS = 14;
/** What the skill folders may take of the command line: the prompt is an argument too, and Windows allows about 32k in all. */
const MAX_SKILL_DIR_CHARS = 6_000;

export interface McpEndpoint {
  baseUrl: string;
  token: string;
}

function resolveShellGuardEntry(): string {
  const sameDir = fileURLToPath(new URL("./claude-shell-guard.js", import.meta.url));
  if (fs.existsSync(sameDir)) return sameDir;
  return fileURLToPath(new URL("../../dist/orchestrator/claude-shell-guard.js", import.meta.url));
}

function resolveMcpBridgeEntry(): string {
  try {
    return fileURLToPath(import.meta.resolve("@acp/mcp-bridge/cli"));
  } catch {
    // Vite-based test runners do not implement import.meta.resolve.
    return fileURLToPath(new URL("../../node_modules/@acp/mcp-bridge/dist/index.js", import.meta.url));
  }
}

export function buildMcpBridge(
  endpoint: McpEndpoint,
  scope: "worker" | "lead",
  workspaceId: string,
  chatSessionId?: string,
  tools?: string[],
  runId?: string
): AdapterMcpBridgeConfig {
  const query = new URLSearchParams({
    workspaceId,
    ...(chatSessionId ? { chatSessionId } : {}),
    ...(tools ? { tools: tools.join(",") } : {}),
    ...(runId ? { runId } : {})
  });
  return {
    serverName: "acp",
    command: process.env.ACP_NODE_BIN ?? process.execPath,
    args: [resolveMcpBridgeEntry()],
    env: { ACP_MCP_URL: `${endpoint.baseUrl}/mcp/${scope}?${query}`, ACP_MCP_TOKEN: scopeMcpToken(endpoint.token, query) }
  };
}

/** For temp CLI config under dataDir/runs, which may carry the daemon token. */
export function writePrivateJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
}

export { daemonPrivatePaths };
/** The folders the sweep may delete: <workspace id>/<task id>, as the repository creates them. */
const WORKSPACE_DIR_RE = /^ws_[0-9a-f]{8}$/;
const TASK_DIR_RE = /^task_[0-9a-f]{8}$/;
/** <task id>-check-<random>, as publishes name their checks. */
const CHECK_NAME_RE = /^task_[0-9a-f]{8}-check-[0-9a-f]{8}$/;
/** Marks a task whose work folder is to be removed, so that the next start finishes what failed. */
const REMOVE_SUFFIX = ".remove";
// Starts the mark of a removal the user asked for, which a restart must finish with the same policy.
// The branch head the user confirmed follows it.
const DISCARD_INTENT = "discard";

/** Whether a file or link below dir is newer than the time. Links are not followed. */
async function hasNewerFile(dir: string, mtimeMs: number): Promise<boolean> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() ? await hasNewerFile(file, mtimeMs) : (await fs.promises.lstat(file)).mtimeMs > mtimeMs) return true;
  }
  return false;
}

/** Whether dir is one of the roots or lies inside one, also when either is reached through a link. */
function isWithin(dir: string, roots: string[]): boolean {
  const real = (file: string) => fs.existsSync(file) ? fs.realpathSync.native(file) : path.resolve(file);
  return roots.some((root) => {
    const rel = path.relative(real(root), real(dir));
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  });
}

/** The folders a CLI may read these skills from. The ones that no longer fit are still there through get_skill. */
export function skillDirs(chosen: FrozenSkill[], offered: FrozenSkill[]): string[] {
  let used = 0;
  const skills = [...chosen, ...[...offered].sort(bySkillScope)];
  // 13: the flag, two quotes and a space each.
  return [...new Set(skills.map((skill) => skill.dir))].filter((dir) => (used += dir.length + 13) <= MAX_SKILL_DIR_CHARS);
}

export function mcpConfigPayload({ serverName, command, args, env }: AdapterMcpBridgeConfig) {
  return { mcpServers: { [serverName]: { command, args, env } } };
}

/**
 * agy reads MCP servers from <cwd>/.agents/mcp_config.json. The file holds no secret: the bridge
 * inherits its URL and token from the CLI's environment. Returns a function that puts the file back.
 */
export function writeAgyMcpConfig(cwd: string, { serverName, command, args }: AdapterMcpBridgeConfig): () => void {
  const dir = path.join(cwd, ".agents");
  const file = path.join(dir, "mcp_config.json");
  const hadDir = fs.existsSync(dir);
  const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const config = original ? (JSON.parse(original) as { mcpServers?: Record<string, unknown> }) : {};
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...config, mcpServers: { ...config.mcpServers, [serverName]: { command, args } } }));
  return () => {
    if (original !== null) fs.writeFileSync(file, original);
    else fs.rmSync(file, { force: true });
    if (!hadDir && fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  };
}

/**
 * Reads MCP server IDs that agy loads globally or from <cwd>/.agents/mcp_config.json.
 * agy has no --strict-mcp-config flag, so read-only turns deny unrelated servers by name.
 */
export function readAgyMcpServerNames(options: { homeDir?: string; cwd?: string; exclude?: string } = {}): string[] {
  const homeDir = options.homeDir ?? os.homedir();
  const exclude = options.exclude?.trim();
  const names = new Set<string>();
  const addFile = (file: string, prefix?: string) => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { mcpServers?: unknown };
      if (!parsed || typeof parsed !== "object" || !parsed.mcpServers || typeof parsed.mcpServers !== "object" || Array.isArray(parsed.mcpServers)) return;
      for (const raw of Object.keys(parsed.mcpServers)) {
        const name = raw.trim();
        if (!name || name === exclude) continue;
        names.add(name);
        if (prefix) names.add(`${prefix}_${name}`);
      }
    } catch {
      // Missing or malformed optional config is ignored.
    }
  };
  addFile(path.join(homeDir, ".gemini", "config", "mcp_config.json"));
  const pluginsDir = path.join(homeDir, ".gemini", "config", "plugins");
  try {
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) addFile(path.join(pluginsDir, entry.name, "mcp_config.json"), entry.name);
    }
  } catch {
    // Plugins folder is optional.
  }
  if (options.cwd) addFile(path.join(options.cwd, ".agents", "mcp_config.json"));
  return Array.from(names);
}

export interface RunOrchestratorDeps {
  repo: DaemonRepository;
  worktreeManager: WorktreeManager;
  dataDir: string;
  configDir?: string;
  providerPool?: ProviderPool;
  getErrorRules?: () => ErrorRules;
  getMaxHandoffs?: () => number;
  resolveAdapter?: (id: string) => AdapterContract;
  onBroadcast?: (msg: WsServerMessage) => void;
  routingConfigLoader?: RoutingConfigLoader;
  verificationGate?: VerificationGate;
  tokenBudget?: number;
  getMcpEndpoint?: () => McpEndpoint | null;
  onTaskSettled?: (task: Task) => void;
  skillsFile?: string;
  /** Ends the task's terminals; a shell holds its folder open on Windows. */
  closeTerminals?: (taskId: string) => Promise<void>;
  /** Saves a restore point when a run ends. */
  checkpoints?: Checkpoints;
  playbooks?: Playbooks;
  /** Without it, no run is offered any skills. */
  skills?: SkillService;
}

export interface StartTaskOptions {
  profile?: TaskProfileId;
  permissionMode?: PermissionMode;
  membershipId?: string;
  provider?: string;
  prompt?: string;
  override?: RoutingOverride;
  selection?: ModelSelection;
  skipVerification?: boolean;
  chatSessionId?: string;
  dispatchTurnId?: string;
  dispatchKey?: string;
  /** Recheck the caller's live dispatch authority at the point where the task is created. */
  assertCanDispatch?: () => void;
  /** The new task starts with the files of this restore point. */
  fromCheckpoint?: { id: string; commitSha: string };
  /** The GitHub issue the task comes from. */
  issueNumber?: number;
  pullRequest?: { number: number; url: string; headBranch: string; headOid: string };
  /** Start this existing queued task instead of creating one. */
  taskId?: string;
  /** Skills whose full text goes into the prompt. */
  skills?: SkillRef[];
  /** Skills that were chosen before, for another task or for the chat message that starts this one. */
  pinnedSkills?: SkillPin[];
  /** Called once the task row exists, before the worktree is prepared. */
  onCreated?: (task: Task) => void;
}

type WorkerPick = ReturnType<typeof pickModel>;
type ReadyWorkerPick = Extract<WorkerPick, { kind: "auto" | "ready" }>;

interface QuotaClaim {
  inboxId: string;
  revision: number;
  note?: string;
}

class WorkerQuotaReached extends Error {
  readonly code = "CONFLICT";

  constructor() {
    super("The selected accounts are at their limits. Choose an available account.");
  }
}

class AttachmentPromptTooLarge extends Error {
  readonly code = "BAD_REQUEST";

  constructor() {
    super("The task and its attachments exceed the worker's prompt limit. Shorten the task, remove an attachment, or choose fewer skills.");
  }
}

interface WorkerReservation {
  accountIdentity: string | null;
  windowStartedAt: string | null;
}

interface RunContext {
  taskId: string;
  rawPrompt: string;
  profile: TaskProfileId;
  permissionMode: PermissionMode;
  followUpPermissionMode?: PermissionMode;
  /** Set when a fallback into Claude lowered Full auto to Auto-edit; persisted only after spawn commits. */
  permissionDowngraded?: boolean;
  workspace: Workspace;
  worktreePath: string;
  branchName: string;
  adapter: AdapterContract;
  membership: ProviderMembershipConfig | null;
  attemptHandoffs: number;
  triedMemberships: Set<string>;
  steering: string[];
  acpConfig: AcpProjectConfig | null;
  deniedAbsPaths: string[];
  diffCommentId: string | null;
  model: string | null;
  effort: EffortLevel | null;
  tier: ModelTier;
  /** Routing score of the task; null when nothing scored it. */
  score: number | null;
  approvedActions: Set<string>;
  circuitBreaker: CircuitBreaker | null;
  skipVerification: boolean;
  modelChoice?: { state: SelectionState; pick: ReadyWorkerPick };
  /** The skills the user chose for the task. */
  skills: FrozenSkill[];
  pauseReason?: { kind: "permission" | "doom_loop"; title: string; detail: string; fingerprint: string };
}

interface LaunchRequest {
  quotaClaim?: QuotaClaim;
  quotaHandoff?: { from: TaskRun; reason: "rate_limit" | "quota_resume" };
  promptText: string;
  /** Mandatory prefix (task + chosen skills) excluding optional generated context. */
  requiredPromptText?: string;
  attachmentDirs?: string[];
  resumeSessionId?: string | null;
  reservation?: WorkerReservation;
  handoffFromRunId?: string;
  isInitial?: boolean;
  routing?: RoutingDecision;
  contextSummary?: ContextSummary;
  /** The catalog that the prompt holds. Without it the launch makes its own, for the record and the folder access. */
  catalog?: SkillCatalog | null;
  /** Skills that this launch adds to the task. */
  addedSkills?: FrozenSkill[];
}

interface ActiveRun {
  runId: string;
  lastToolTarget?: string;
  toolTargets: Map<string, string>;
  reportAnswer?: string;
  deniedTargets: Set<string>;
  writesOutside: boolean;
  pid: number;
  stopMode: "none" | "user" | "steer" | "pause_inbox";
  /** The process has ended and been collected, so its PID may belong to someone else now. */
  exited?: boolean;
  closedPromise: Promise<void>;
  pauseKill?: Promise<void>;
  externalSessionId: string | null;
  lastLogOffset: number | null;
  recentLines: string[];
  recentErrorLines: string[];
  resultError?: string;
  context: RunContext;
}

function pushBounded(buffer: string[], line: string, max: number): void {
  buffer.push(line);
  if (buffer.length > max) buffer.shift();
}

const skillsDoNotFit = (advice: string): Error =>
  Object.assign(new Error(`The chosen skills do not fit. ${advice}.`), { code: "BAD_REQUEST" });

function requireCommentFits(comment: CommentText, chosen: string): void {
  if (commentFits(comment, chosen)) return;
  throw Object.assign(new Error("The comment does not fit beside the skills chosen for this task, so no fix was started. " +
    "Shorten the comment, or fix it in a task with fewer skills."), { code: "BAD_REQUEST" });
}

/** get_skill goes by name, so a newly chosen skill replaces the one that has its name, also an older copy of itself. */
const mergeByName = <T extends SkillRef>(known: T[], added: T[]): T[] =>
  [...known.filter((skill) => !added.some((a) => a.name === skill.name)), ...added];

/** What an approved recovery keeps free for the repository context it was approved to get. */
const EXPANDED_CONTEXT_ROOM = 4_000;
/** The task behind a comment is only background for its fix, so it may not take the room of that context. */
const BACKGROUND_ROOM = 2_000;

const lostSkills = (names: string[]): string =>
  `The saved copy of these skills is missing or was changed, so the task goes on without them: ${names.join(", ")}.`;

const unavailableQuotaSkills = (names: string[]): Error =>
  conflict(`Cannot continue until the saved copies of these skills are available: ${names.join(", ")}.`);

const noMembership = (message: string): Error => Object.assign(new Error(message), { code: "NO_MEMBERSHIP" });

const stoppedError = (taskId: string): Error =>
  Object.assign(new Error(`Task ${taskId} was stopped while starting`), { code: "STOPPED" });

const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

// A missing cwd or log directory also raises ENOENT; only a spawn failure inside an existing worktree means a missing CLI.
function isMissingBinary(err: unknown, worktreePath: string): boolean {
  const { code, syscall } = err as NodeJS.ErrnoException;
  return code === "ENOENT" && Boolean(syscall?.startsWith("spawn")) && fs.existsSync(worktreePath);
}

// Command approval is bound to the last synced .acp.yaml command snapshot so git pull changes need re-sync.
function commandsApproved(workspace: Workspace, liveConfig: AcpProjectConfig | null): boolean {
  if (workspace.allowBootstrapCommands !== true || !liveConfig || !workspace.acpConfig) return false;
  return (
    JSON.stringify(liveConfig.bootstrap.prepareCommands) === JSON.stringify(workspace.acpConfig.bootstrap.prepareCommands) &&
    JSON.stringify(liveConfig.bootstrap.cleanupCommands) === JSON.stringify(workspace.acpConfig.bootstrap.cleanupCommands)
  );
}

export function verificationCommandsApproved(workspace: Workspace, liveConfig: AcpProjectConfig | null): boolean {
  return commandsApproved(workspace, liveConfig) &&
    JSON.stringify(liveConfig?.verify) === JSON.stringify(workspace.acpConfig?.verify);
}

const MAX_TEST_COMMAND_CHARS = 200;

// Read from the branch tasks start from: not what happens to be checked out, and not what an agent has edited.
function hasNpmTestScript({ rootPath, mainBranch }: Workspace): boolean {
  try {
    // Not the bare name: Windows would take a git.exe lying in the repository.
    const git = resolveExecutable("git", ["show", `${mainBranch}:package.json`, "--"], { cwd: rootPath });
    const manifest = execFileSync(git.command, git.args,
      { cwd: rootPath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5_000 });
    const testScript = JSON.parse(manifest).scripts?.test;
    return typeof testScript === "string" && !isNpmNoTestStub(testScript);
  } catch {
    return false;
  }
}

/**
 * The test commands the agent may run without asking, as it has to type them: those of .acp.yaml that the user approved.
 * A project without that file gets `npm test` if it has such a script, with no approval: the user chose this,
 * knowing that the script runs code the agent may have written.
 */
function approvedVerifyCommands(workspace: Workspace): string[] {
  let config: AcpProjectConfig | null;
  try {
    // The file as it is now, not as the task started with it: a command the user took out must not be allowed again.
    config = loadAcpConfig(workspace.rootPath);
  } catch {
    return [];
  }
  if (!config) return hasNpmTestScript(workspace) ? ["npm test"] : [];
  if (!verificationCommandsApproved(workspace, config)) return [];
  const { build, lint, test } = config.verify;
  return [...build, ...lint, ...test]
    .map(({ command, args }) => [command, ...args])
    // Anything else (spaces, quotes, *, shell operators) would change what a permission rule or the shell reads.
    .filter((words) => words.every((word) => PLAIN_WORD.test(word)))
    .map((words) => words.join(" "))
    // The hint has to fit on the command line next to the prompt.
    .filter((line) => line.length <= MAX_TEST_COMMAND_CHARS);
}

// agy often reads files with a shell command. Headless, that is denied and the run ends with nothing changed.
const AGY_HINT = "# Files\nRead, search and list files with your file tools, not with shell commands: a shell command that was not allowed to you is denied and ends the run.";

const testHint = (commands: string[]): string =>
  `# Commands\nYou may run these without asking. Type each one exactly, alone, with no pipe, redirect or cd:\n${commands.map((c) => `- ${c}`).join("\n")}`;

function launchHints(context: RunContext, workspace: Workspace) {
  const { adapter, profile, permissionMode } = context;
  const agy = adapter.id === "antigravity-cli";
  const testCommands = profile === "cross_review" || (agy && permissionMode === "ask") || adapter.id === "codex-cli"
    ? [] : approvedVerifyCommands(workspace);
  const coreHint = [agy && AGY_HINT, testCommands.length > 0 && testHint(testCommands)]
    .filter(Boolean).map((block) => `\n\n${block}`).join("");
  return { testCommands, coreHint };
}

const conflict = (message: string): Error => Object.assign(new Error(message), { code: "CONFLICT" });

function inboxConflict(): Error {
  return Object.assign(new Error("Inbox item is already resolved"), { code: "CONFLICT" });
}

function toolTarget(data: Record<string, unknown>): string | undefined {
  const message = data.message as { content?: { type: string; input?: unknown }[] } | undefined;
  const block = Array.isArray(message?.content) ? message.content.findLast((b) => b?.type === "tool_use") : undefined;
  const step = data.step_update as { tool_info?: { parameters?: unknown } } | undefined;
  for (const value of [block?.input, step?.tool_info?.parameters, data.tool_input, data.input, data.parameters, data.item, data]) {
    if (!value || typeof value !== "object") continue;
    const input = value as Record<string, unknown>;
    const target = [input.command, input.CommandLine, input.file_path].find((v) => typeof v === "string" && v.trim());
    if (typeof target === "string") return target.trim();
  }
  return undefined;
}

function trackClaudeTools(active: ActiveRun, data: Record<string, unknown>): void {
  const message = data.message as { content?: unknown } | undefined;
  if (!Array.isArray(message?.content)) return;
  for (const block of message.content) {
    if (block?.type === "tool_use" && typeof block.id === "string") {
      const target = toolTarget({ input: block.input });
      if (target) active.toolTargets.set(block.id, target);
    } else if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
      active.toolTargets.delete(block.tool_use_id);
    }
  }
}

function reportAnswer({ data, summary, type }: ParsedAdapterEvent): string | undefined {
  if (type !== "run.output") return;
  const item = data.item as { type?: string } | undefined;
  const result = data.result as { response?: unknown } | undefined;
  const answer = data.type === "item.completed" && item?.type === "agent_message" ? summary
    : data.type === "result" ? data.result
    : data.event === "result" ? result?.response : undefined;
  if (typeof answer === "string" && answer.trim()) {
    return scrubSecretsAndPii(answer.trim()).text.slice(0, 4000);
  }
}

// Recognize tool completions carried by the adapters as generic output. The
// original payload remains intact for permission and error fingerprint checks.
function normalizeToolEvent(event: ParsedAdapterEvent): ParsedAdapterEvent {
  if (event.type !== "run.output") return event;
  const item = event.data.item as { type?: unknown; command?: unknown } | undefined;
  if (item?.type === "command_execution") {
    return { ...event, type: "run.tool", summary: String(item.command ?? event.summary), highSignal: true };
  }
  const message = event.data.message as { content?: Array<{ type?: unknown }> } | undefined;
  if (Array.isArray(message?.content) && message.content.some((block) => block?.type === "tool_result")) {
    return { ...event, type: "run.tool", highSignal: true };
  }
  return event;
}

export class RunOrchestrator {
  private readonly activeByTask = new Map<string, ActiveRun>();
  /** Cleanup of each task's last run. Its worktree is removed only after it. */
  private readonly leftovers = new Map<string, Promise<void>>();
  private readonly transitioning = new Set<string>();
  private readonly transitions = new Map<string, Promise<unknown>>();
  /** Work of the daemon's own that transitions wait for. It refuses nobody and does not count as activity. */
  private readonly background = new Map<string, Promise<unknown>>();
  private readonly stopRequested = new Set<string>();
  /** Ends the prepare commands of a start in progress. */
  private readonly startAborts = new Map<string, AbortController>();
  private readonly pausedByTask = new Map<string, ActiveRun>();
  /** Set until the database row is removed. Late scheduler/run callbacks must become no-ops. */
  private readonly deletingTasks = new Set<string>();
  private readonly mergeHolds = new Map<string, Promise<void>>();
  private portAllocation: Promise<unknown> = Promise.resolve();
  /** Blocks of the checks of running publishes, which no task records. */
  private readonly checkPorts = new Set<number>();
  private stoppingAll = false;
  /** Set by the first stopAll and never cleared: the daemon is going away. */
  private stopped = false;
  private readonly bootstrapManager = new WorktreeBootstrapManager();
  private readonly resolveAdapter: (id: string) => AdapterContract;
  private broadcast: (msg: WsServerMessage) => void;

  constructor(private readonly deps: RunOrchestratorDeps) {
    this.resolveAdapter = deps.resolveAdapter ?? getAdapter;
    this.broadcast = deps.onBroadcast ?? (() => {});
  }

  setBroadcaster(fn: (msg: WsServerMessage) => void): void {
    this.broadcast = fn;
  }

  get isActive(): boolean {
    return this.activeByTask.size > 0 || this.transitioning.size > 0;
  }

  private get tokenBudget(): number {
    return this.deps.tokenBudget ?? this.deps.routingConfigLoader?.getConfig().contextTokenBudget ?? 6000;
  }

  private newCircuitBreaker(): CircuitBreaker {
    return new CircuitBreaker(this.deps.routingConfigLoader?.getConfig().circuitBreaker ?? {
      maxRepeatedErrors: 3, maxConsecutiveToolErrors: 4, maxDiffLines: 1500
    });
  }

  private skillRegistry(): SkillRegistry | null {
    return this.deps.skillsFile ? loadSkillRegistry(this.deps.skillsFile) : null;
  }

  private skillsText(profile: TaskProfileId, prompt: string): string {
    const registry = this.skillRegistry();
    return registry ? scrubSecretsAndPii(selectSkills(registry, profile, prompt).map((s) => s.instructions).join("\n\n")).text : "";
  }

  /** The chosen skills, frozen. Throws BAD_REQUEST when one cannot be used or they do not fit beside the task. */
  private async chooseSkills(workspace: Workspace, prompt: string, options: StartTaskOptions): Promise<{ skills: FrozenSkill[]; lost: string[] }> {
    if (!this.deps.skills) return { skills: [], lost: [] };
    // A task that waited holds what was chosen then, not what its skills look like now.
    const pins = options.taskId ? this.deps.repo.skills.listTaskSkills(options.taskId) : options.pinnedSkills ?? [];
    const refs = options.taskId ? [] : options.skills ?? [];
    const { skills: pinned, lost } = await this.deps.skills.pinned(pins, workspace);
    const skills = mergeByName(pinned, await this.deps.skills.resolve(refs, workspace));
    if (skills.length && skillBudget({ profile: options.profile ?? "quick_fix", task: prompt, skills }).over) {
      // A rewind keeps the task's skills, so only the message can change.
      throw skillsDoNotFit(options.fromCheckpoint ? "Shorten the new message" : "Remove one or shorten the task");
    }
    return { skills, lost };
  }

  /** The context of a run that continues the task, with the task's skills from their checked copies. Never throws. */
  private async withTaskSkills(context: RunContext): Promise<RunContext> {
    return { ...context, skills: await this.taskSkills(context) ?? context.skills };
  }

  private async taskSkills({ taskId, workspace }: Pick<RunContext, "taskId" | "workspace">): Promise<FrozenSkill[] | null> {
    if (!this.deps.skills) return null;
    const { skills, lost } = await this.deps.skills.pinned(this.deps.repo.skills.listTaskSkills(taskId), workspace);
    if (lost.length) this.warnOnce(taskId, lostSkills(lost));
    return skills;
  }

  private async quotaSkills({ taskId, workspace }: Pick<RunContext, "taskId" | "workspace">): Promise<FrozenSkill[]> {
    const pins = this.deps.repo.skills.listTaskSkills(taskId);
    if (!pins.length) return [];
    if (!this.deps.skills) throw unavailableQuotaSkills(pins.map(({ name }) => name));
    const { skills, lost } = await this.deps.skills.pinned(pins, workspace);
    if (lost.length) throw unavailableQuotaSkills(lost);
    return skills;
  }

  /** What a resumed session was offered: its prompt still names those copies. For the record and the folder access. */
  private async resumedCatalog({ workspace, skills: chosen }: RunContext, runId: string | undefined): Promise<SkillCatalog | null> {
    if (!this.deps.skills || !runId) return null;
    const offered = this.deps.repo.skills.listRunSkills(runId)
      .filter((skill) => !skill.selected && !chosen.some((c) => c.name === skill.name));
    const { skills } = await this.deps.skills.pinned(offered, workspace);
    return { skills, snapshotRoot: "", block: "", warning: null };
  }

  /** What this run is offered beside its chosen skills. Never throws: a task also runs without a catalog. */
  private async catalogFor({ workspace, membership, adapter, skills }: Pick<RunContext, "workspace" | "membership" | "adapter" | "skills">): Promise<SkillCatalog | null> {
    if (!this.deps.skills) return null;
    try {
      return await this.deps.skills.catalogFor(workspace, membership ?? { adapter: adapter.id }, skills);
    } catch (err: unknown) {
      console.error("[acp-daemon] the skills could not be listed:", err);
      return { skills: [], snapshotRoot: "", block: "", warning: "The skills could not be listed, so none are offered." };
    }
  }

  /** Everything about the routing that does not depend on the account; `route` then adds the account's model. */
  private async scoreTask(workspace: Workspace, prompt: string, profile: TaskProfileId, override?: RoutingOverride) {
    const config = this.deps.routingConfigLoader?.getConfig();
    if (!config) return null;
    const acpConfig = loadAcpConfig(workspace.rootPath);
    const compiled = await compileContext({ repoPath: workspace.rootPath, prompt, tokenBudget: this.tokenBudget, denyPaths: acpConfig?.env.denyPaths });
    const signals = computeRoutingSignals({
      prompt, profile, hasOracle: Boolean(acpConfig?.verify.build.length || acpConfig?.verify.test.length),
      matchedFileCount: compiled.files.length, estimatedTokens: compiled.summary.totalTokensEstimate
    });
    const route = (adapterId: string) => routeTask2D({ config, adapterId, signals, override });
    // The adapter only decides the model, so the tier is known before an account is.
    return { ...compiled, route, tier: route(DEFAULT_ADAPTER_ID).tier };
  }

  private accountOptions(tier: ModelTier | undefined) {
    const tierModels = this.deps.routingConfigLoader?.getConfig().tierModels;
    return {
      weight: tier === "frontier" ? "heavy" as const : "routine" as const,
      hasTopModel: (adapterId: string) => Boolean(tierModels?.[adapterId]?.frontier)
    };
  }

  /** The plan shows what will really run, not what was asked for. */
  private asItRuns(routing: RoutingDecision, adapterId: string): RoutingDecision {
    const effort = this.resolveAdapter(adapterId).effectiveEffort?.(routing.model, routing.effort) ?? routing.effort;
    if (effort === routing.effort) return routing;
    const reason = `${routing.effort} effort is not available on ${routing.model}, so it runs as ${effort}.`;
    return { ...routing, effort, rationale: [...routing.rationale, reason] };
  }

  private newWorkerSelection(workspace: Workspace, options: StartTaskOptions): SelectionState {
    if (options.selection?.mode === "pinned") this.deps.providerPool?.validateSelection(options.selection);
    const selection = workerChoice(this.deps.repo, workspace.id, options.chatSessionId, options.selection);
    const { membershipId, provider, override } = options;
    if (selection.mode === "pinned" && (membershipId || provider || override?.tier || override?.model || override?.effort)) {
      throw Object.assign(new Error("Choose the account, model and effort together."), { code: "BAD_REQUEST" });
    }
    return initialSelectionState(selection);
  }

  updateSelection(taskId: string, { selection, revision }: UpdateSelectionInput): Task {
    const { repo, providerPool } = this.deps;
    if (!repo.getTask(taskId)) throw Object.assign(new Error("Task not found."), { code: "NOT_FOUND" });
    const current = repo.models.readTask(taskId);
    const stale = () => conflict("The task's model choice has changed. Refresh and try again.");
    if (current.revision !== revision) throw stale();
    if (repo.listInboxItems({ taskId, status: "pending" }).some((item) => item.kind === "quota_reached")) {
      throw conflict("Choose a model from the task's quota approval.");
    }
    if (selection.mode === "pinned" && !providerPool) throw conflict("Choose an available account, model and effort.");
    providerPool?.validateSelection(selection);
    const next = this.isBusy(taskId)
      ? { ...current, nextSelection: selection, revision: revision + 1 }
      : { ...initialSelectionState(selection), revision: revision + 1 };
    if (!repo.models.saveTask(taskId, next, revision)) throw stale();
    const task = repo.getTask(taskId)!;
    this.broadcast({ kind: "task.updated", task });
    return task;
  }

  private workerPick(state: SelectionState): Exclude<WorkerPick, { kind: "pause" }> {
    const pick = pickModel(this.deps.providerPool, state, "worker");
    if (pick.kind === "pause") throw new WorkerQuotaReached();
    return pick;
  }

  private readyWorker(state: SelectionState): ReadyWorkerPick {
    const pick = this.workerPick(state);
    if (pick.kind === "wait") throw noMembership("The selected account is busy.");
    return pick;
  }

  private withWorkerModel(context: RunContext, state: SelectionState, pick: ReadyWorkerPick): RunContext {
    return {
      ...context, modelChoice: { state, pick },
      ...(pick.kind === "ready" && { model: pick.target.model, effort: pick.target.reasoningEffort })
    };
  }

  private reserveWorker(membership: ProviderMembershipConfig | null): WorkerReservation | undefined {
    if (!membership) return undefined;
    const pool = this.deps.providerPool!;
    const accountIdentity = pool.quotaIdentity(membership.id);
    const windowStartedAt = pool.acquireSlot(membership.id);
    return { accountIdentity, windowStartedAt };
  }

  private resumeSession(context: RunContext, previous: TaskRun | undefined): string | null {
    if (!context.adapter.capabilities.supportsSessionResume || !previous ||
        previous.provider !== context.adapter.id || previous.membershipId !== (context.membership?.id ?? null) ||
        previous.model !== context.model || !previous.externalSessionId) return null;
    if (context.membership && profileHomeOf(context.membership)) {
      // Resolving the binding also clears session IDs if this account's home changed.
      if (!this.deps.providerPool!.quotaIdentity(context.membership.id)) return null;
      return this.deps.repo.getTaskRun(previous.id)?.externalSessionId ?? null;
    }
    return previous.externalSessionId;
  }

  private pinnedRouting(target: ModelTarget, routing: RoutingDecision | undefined, input: StartTaskOptions): RoutingDecision {
    const signals = routing?.signals ?? computeRoutingSignals({
      profile: input.profile ?? "quick_fix", prompt: input.prompt ?? "", hasOracle: false, matchedFileCount: 0, estimatedTokens: 0
    });
    return {
      tier: routing?.tier ?? "balanced", signals,
      score: routing?.score ?? (signals.oracleStrength + signals.impactRadius + signals.dependencyDepth + signals.ambiguity + signals.contextSize),
      model: target.model, effort: target.reasoningEffort, overridden: true,
      rationale: [...signals.reasons, `Selected ${target.model} at ${target.reasoningEffort} effort.`]
    };
  }

  /** `queues`: the caller starts with startOrQueue, so a busy account does not block the start. */
  async previewDryRun(workspace: Workspace, input: StartTaskOptions = {}, queues = false): Promise<DryRunPreview> {
    const pool = this.deps.providerPool;
    const permissionMode = input.permissionMode ?? "auto_edit";
    const state = this.newWorkerSelection(workspace, input);
    const scored = await this.scoreTask(workspace, input.prompt ?? "", input.profile ?? "quick_fix", input.override);
    const pick = this.workerPick(state);
    const selected = pick.kind === "auto" ? pool?.select({ preferredId: input.membershipId, adapterFilter: input.provider, ...this.accountOptions(scored?.tier) }) : undefined;
    const free = selected?.membership ?? null;
    // As startOrQueue: a task whose account is only busy can still be started, and waits.
    const busy = pick.kind === "auto" && queues && pool && (!free || (input.membershipId && free.id !== input.membershipId))
      ? pool.selectMembership({ preferredId: input.membershipId, adapterFilter: input.provider, ignoreConcurrency: true })
      : null;
    const waits = pick.kind === "wait" || (busy !== null && (!input.membershipId || busy.id === input.membershipId));
    const membership = pick.kind !== "auto" ? pick.membership : waits ? busy : free;
    const adapterId = membership?.adapter ?? (pool ? null : (input.provider ?? DEFAULT_ADAPTER_ID));
    const capabilities = adapterId ? this.resolveAdapter(adapterId).capabilities : null;
    const dirtyRepo = await this.deps.worktreeManager.isDirty(workspace.rootPath);

    const warnings: string[] = [];
    if (permissionMode === "full_auto") {
      warnings.push(adapterId === "claude-code"
        ? "Claude Full auto runs shell commands without a filesystem sandbox. Protected files and merge checks still apply."
        : "Full auto runs without asking for permission in the work folder. Protected files and merge checks still apply.");
    }
    if (dirtyRepo) warnings.push("Repository has uncommitted changes; commit or stash before starting.");
    if (pool && !membership) warnings.push("No healthy provider membership is available.");
    if (input.membershipId && membership && membership.id !== input.membershipId) {
      warnings.push(`Requested membership ${input.membershipId} is unavailable; ${membership.id} will be used.`);
    }
    if (waits) warnings.push("The account is busy, so the task will wait and start by itself.");
    else if (selected?.reason) warnings.push(selected.reason);
    if (capabilities && !capabilities.supportsMidFlightSteering) {
      warnings.push(
        capabilities.supportsSessionResume
          ? "Steering stops the run and resumes the session."
          : "Steering stops the run and starts a Clean Handoff."
      );
    }
    try {
      this.skillRegistry();
    } catch (err: unknown) {
      warnings.push(`The task will not start. ${toError(err).message}`);
    }
    if (this.deps.skills) {
      const { skills } = await this.chooseSkills(workspace, input.prompt ?? "", input).catch((err: unknown) => {
        warnings.push(`The task will not start. ${toError(err).message}`);
        return { skills: [] };
      });
      const adapter = this.resolveAdapter(adapterId ?? DEFAULT_ADAPTER_ID);
      const catalog = await this.catalogFor({ workspace, membership, adapter, skills });
      if (catalog?.warning) warnings.push(catalog.warning);
    }
    if (adapterId === "codex-cli" && fs.existsSync(path.join(workspace.rootPath, ".env"))) {
      warnings.push(
        "codex-cli does not support CLI --settings file deny rules; worktree isolation still avoids copying .env."
      );
    }

    const routing = scored?.route(adapterId ?? DEFAULT_ADAPTER_ID);
    const fallback = state.selection.mode === "pinned" ? state.selection.fallback : null;
    return {
      workspaceId: workspace.id,
      profile: input.profile ?? "quick_fix",
      permissionMode,
      selectedMembershipId: membership?.id ?? null,
      waits,
      adapter: adapterId,
      fallbackOrder: pick.kind === "auto" ? pool?.getFallbackOrder(membership?.id ?? null) ?? []
        : fallback && fallback.accountId !== membership?.id ? [fallback.accountId] : [],
      branchName: "acp/<task-id>",
      dirtyRepo,
      capabilities,
      warnings,
      routing: pick.kind !== "auto" ? this.pinnedRouting(pick.target, routing, input)
        : routing ? this.asItRuns(routing, adapterId ?? DEFAULT_ADAPTER_ID) : null,
      contextSummary: scored?.summary ?? null
    };
  }

  private createStartTask(workspace: Workspace, prompt: string, options: StartTaskOptions, skills: SkillPin[], queued = false): Task {
    return this.deps.repo.runInTransaction(() => {
      options.assertCanDispatch?.();
      const task = this.deps.repo.createTask({ workspaceId: workspace.id, prompt, profile: options.profile,
        // The base this request was checked against; a queued task must not follow a later change.
        baseBranch: workspace.mainBranch,
        permissionMode: options.permissionMode,
        chatSessionId: options.chatSessionId, parentCheckpointId: options.fromCheckpoint?.id, issueNumber: options.issueNumber,
        pullRequest: options.pullRequest, selection: options.selection, dispatchTurnId: options.dispatchTurnId, dispatchKey: options.dispatchKey,
        queuedStart: queued ? options : undefined });
      if (skills.length) this.deps.repo.skills.saveTaskSkills(task.id, skills);
      return task;
    });
  }

  /** As startTask, but when every usable account is only busy, the task waits for one instead of being refused. */
  async startOrQueue(workspace: Workspace, prompt: string, options: StartTaskOptions): Promise<{ task: Task; run: TaskRun | null }> {
    if (options.taskId) return this.startTask(workspace, prompt, options, true);
    const state = this.newWorkerSelection(workspace, options);
    options = { ...options, selection: state.selection };
    // Before the first attempt, which also refuses a bad choice now rather than when its turn comes. An await between
    // the refusal below and saving the queued row could miss the moment an account gets free.
    const { skills, lost } = await this.chooseSkills(workspace, prompt, options);
    const pinnedSkills = [...(options.pinnedSkills ?? []).filter((pin) => lost.includes(pin.name)), ...skills];
    let created = false;
    try {
      return await this.startTask(workspace, prompt, { ...options, skills: [], pinnedSkills, onCreated: (task) => {
        created = true;
        options.onCreated?.(task);
      } }, true);
    } catch (err: unknown) {
      if (created || (err as { code?: string }).code !== "NO_MEMBERSHIP") throw err;
      // The account may have hit its limit while this busy start was being refused.
      if (pickModel(this.deps.providerPool, state, "worker").kind === "pause") {
        return this.pauseStart(workspace, prompt, options, pinnedSkills);
      }
      if (state.selection.mode === "auto") {
        const usable = this.deps.providerPool?.selectMembership({ preferredId: options.membershipId, adapterFilter: options.provider, ignoreConcurrency: true });
        if (!usable || (options.membershipId && usable.id !== options.membershipId)) throw err;
      }
      const task = this.createStartTask(workspace, prompt, options, pinnedSkills, true);
      this.broadcast({ kind: "task.updated", task });
      options.onCreated?.(task);
      this.emitEvent(task.id, null, "task.warning", { summary: "Every account that can run this task is busy. It starts by itself when one is free." });
      return { task, run: null };
    }
  }

  /** The waiting tasks of one project, oldest first, with what they were started with. */
  waitingTasks(workspaceId: string): Array<{ id: string; options: StartTaskOptions }> {
    return this.deps.repo.listQueuedStarts(workspaceId).flatMap(({ id }) => {
      const options = this.deps.repo.models.queuedStart(id);
      return options ? [{ id, options }] : [];
    });
  }

  async startTask(workspace: Workspace, prompt: string, opts: StartTaskOptions, pauseAtQuota: true): Promise<{ task: Task; run: TaskRun | null }>;
  async startTask(workspace: Workspace, prompt: string, opts?: string | StartTaskOptions): Promise<{ task: Task; run: TaskRun }>;
  async startTask(
    workspace: Workspace,
    prompt: string,
    opts?: string | StartTaskOptions,
    pauseAtQuota = false
  ): Promise<{ task: Task; run: TaskRun | null }> {
    const options: StartTaskOptions = typeof opts === "string" ? { provider: opts } : (opts ?? {});
    const { taskId } = options;
    if (!taskId) {
      // Registered as a transition once the row exists, so stopTask and stopAll also reach a start that is still bootstrapping.
      const start = this.startRun(workspace, prompt, { ...options, onCreated: (task) => {
        if (task.status !== "needs_approval") {
          this.withTransition(task.id, () => start).catch(() => {});
          this.broadcast({ kind: "task.updated", task });
        }
        options.onCreated?.(task);
      } }, pauseAtQuota);
      return start;
    }
    // Checked and registered without an await in between, so a queued row is only ever started once.
    const task = this.deps.repo.getTask(taskId);
    if (!task || task.workspaceId !== workspace.id) throw Object.assign(new Error("Task not found in this project."), { code: "NOT_FOUND" });
    if (this.deletingTasks.has(taskId)) throw conflict("The task is being deleted.");
    if (this.transitioning.has(taskId) || this.activeByTask.has(taskId) || task.status !== "queued") {
      throw new Error(`Task ${taskId} is busy`);
    }
    const queuedOptions = this.deps.repo.models.queuedStart(taskId);
    // Registered as a transition so stopTask and stopAll also reach a task that is still bootstrapping.
    return this.withTransition(taskId, () => this.startRun(this.deps.repo.getTaskWorkspace(task)!, task.prompt, {
      ...options, ...queuedOptions, profile: task.profile, permissionMode: task.permissionMode ?? "auto_edit",
      chatSessionId: task.chatSessionId ?? undefined, issueNumber: task.issueNumber ?? undefined
    }, pauseAtQuota).catch((err: unknown) => {
      const { code } = err as { code?: string };
      // A stop by the user always fails the row. Otherwise these codes leave it queued for a later attempt.
      const stopped = this.stopRequested.has(taskId) && !this.stoppingAll;
      const { choiceUnavailable } = err as { choiceUnavailable?: boolean };
      const retryable = choiceUnavailable || code === "NO_MEMBERSHIP" || code === "REPO_DIRTY" || code === "STOPPED" || code === "UNLANDED";
      if (choiceUnavailable && !stopped) this.warnOnce(taskId, "The task waits: its saved account or model is not available. Choose another model and it starts by itself.");
      if (code === "UNLANDED") this.warnOnce(taskId, `The task waits because of an earlier start. ${toError(err).message} It then starts by itself.`);
      if ((stopped || !retryable) && this.deps.repo.getTask(taskId)?.status !== "failed") {
        if (!stopped) this.emitEvent(taskId, null, "run.error", { message: toError(err).message, code: "START_ERROR" });
        this.setTaskStatus(taskId, "failed");
      }
      throw err;
    }));
  }

  private async startRun(
    workspace: Workspace,
    prompt: string,
    options: StartTaskOptions,
    pauseAtQuota: boolean,
    quota?: { state: SelectionState; claim: QuotaClaim }
  ): Promise<{ task: Task; run: TaskRun | null }> {
    const profile = options.profile ?? "quick_fix";
    const pool = this.deps.providerPool;
    const { repo } = this.deps;
    const readState = () => quota?.state ?? (options.taskId ? repo.models.readTask(options.taskId) : this.newWorkerSelection(workspace, options));
    let state = readState();
    // Stored tasks keep their choice even if the linked chat or caller's defaults change.
    options = { ...options, selection: state.selection };

    const select = (pick: ReadyWorkerPick, tier?: ModelTier) => {
      if (pick.kind === "ready") return { membership: pick.membership, reason: undefined };
      if (!pool) return { membership: null, reason: undefined };
      const selected = pool.select({ quotaContinuation: Boolean(quota), preferredId: options.membershipId, adapterFilter: options.provider, ...this.accountOptions(tier) });
      if (!selected.membership) throw noMembership("No eligible provider membership is available");
      if (options.membershipId && selected.membership.id !== options.membershipId) {
        throw noMembership(`Requested membership ${options.membershipId} is unavailable`);
      }
      return selected;
    };
    const ready = () => {
      try {
        return this.readyWorker(state);
      } catch (err: unknown) {
        const choice = state.nextSelection ?? state.selection;
        if (pauseAtQuota && options.taskId && (err as { code?: string }).code === "CONFLICT" &&
            choice.mode === "pinned" && choice.fallback && (state.nextSelection || state.activeSlot !== "fallback") &&
            pool?.checkTarget(choice.primary, "worker") === "limited") {
          // A stored choice may have lost its backup while waiting. New choices still require a valid backup.
          throw new WorkerQuotaReached();
        }
        throw err;
      }
    };
    // Refused before the repository is read: a waiting task is tried again and again.
    try {
      select(ready());
    } catch (err) {
      if (!pauseAtQuota || !(err instanceof WorkerQuotaReached)) throw err;
    }
    // Before the worktree exists, so an invalid skills file fails with nothing to roll back.
    const skills = this.skillsText(profile, prompt);
    const { skills: chosen, lost } = await this.chooseSkills(workspace, prompt, options);
    if (quota) {
      const unavailable = !this.deps.skills && options.taskId
        ? repo.skills.listTaskSkills(options.taskId).map(({ name }) => name)
        : lost;
      if (unavailable.length) throw unavailableQuotaSkills(unavailable);
    }
    const pins = [...(options.pinnedSkills ?? []).filter((pin) => lost.includes(pin.name)), ...chosen];
    const checked = () => {
      state = readState();
      if (options.taskId && this.stopRequested.has(options.taskId)) throw stoppedError(options.taskId);
      try {
        return ready();
      } catch (err) {
        if (!pauseAtQuota || !(err instanceof WorkerQuotaReached)) throw err;
        return null;
      }
    };
    if (!checked()) return this.pauseStart(workspace, prompt, options, pins);
    const scored = await this.scoreTask(workspace, prompt, profile, options.override);
    // No await from here until the slot is taken, so concurrent starts cannot exceed the limit.
    const initialPick = checked();
    if (!initialPick) return this.pauseStart(workspace, prompt, options, pins);
    let pick: ReadyWorkerPick = initialPick;
    const { membership, reason: accountReason } = select(pick, scored?.tier);
    const adapter = this.resolveAdapter(membership?.adapter ?? options.provider ?? DEFAULT_ADAPTER_ID);
    // Before the slot is taken: nothing may throw between that and the try that releases it.
    const autoRouting = scored?.route(adapter.id);
    let routing = pick.kind === "ready" ? this.pinnedRouting(pick.target, autoRouting, { ...options, prompt }) : autoRouting;
    if (!options.taskId) options.assertCanDispatch?.();
    let reservation = this.reserveWorker(membership);

    let context: RunContext;
    try {
      context = await this.prepareWorktree(workspace, prompt, profile, adapter, membership, options, chosen, quota?.claim);
      context = { ...context, model: routing?.model ?? null, effort: routing?.effort ?? null,
        tier: routing?.tier ?? "balanced", score: routing?.score ?? null, skipVerification: options.skipVerification ?? false,
        modelChoice: { state, pick } };
      // Stopped while bootstrapping: nothing may be spawned for it.
      if (this.stopRequested.has(context.taskId)) {
        // startTask decides about a queued row; nothing would ever start another one again.
        if (!options.taskId) this.setTaskStatus(context.taskId, "failed");
        await this.rollbackWorktree(context.taskId, context);
        throw stoppedError(context.taskId);
      }
    } catch (err: unknown) {
      if (membership) pool!.releaseSlot(membership.id);
      throw err;
    }

    if (lost.length) this.warnOnce(context.taskId, lostSkills(lost));

    for (;;) {
      // Again for another account: its CLI may load other skills by itself.
      const catalog = await this.catalogFor(context);
      try {
        const requiredPromptText = [
          TASK_PROFILES[profile].promptPrefix + prompt,
          selectedBlock(chosen)
        ].filter(Boolean).join("\n\n");
        const run = await this.launchRun(context, {
          // A prompt that is too long is cut at the end, so what matters most comes first.
          promptText: [
            requiredPromptText,
            catalog?.block,
            skills && `# Skills\n${skills}`,
            scored?.compiledText && `# Repository Context\n${scored.compiledText}`
          ].filter(Boolean).join("\n\n"),
          requiredPromptText,
          catalog,
          reservation,
          quotaClaim: quota?.claim,
          addedSkills: chosen,
          isInitial: true,
          // A fallback for a missing CLI is another account than the reason names.
          routing: routing ? { ...routing, model: context.model,
            ...(context.membership?.id === membership?.id && accountReason ? { accountReason } : {}) } : undefined,
          contextSummary: scored?.summary
        });
        return { task: this.deps.repo.getTask(context.taskId)!, run };
      } catch (err: unknown) {
        if (pauseAtQuota && pick.kind === "ready" && (err instanceof WorkerQuotaReached ||
          (pick.slot === "fallback" && isMissingBinary(err, context.worktreePath)))) {
          // The selected account can fill up while the checkout is being prepared. Apply a pending choice or its backup.
          const latest = repo.models.readTask(context.taskId);
          const changed = latest.revision !== state.revision;
          state = latest;
          const alternate = pick.slot === "primary" || changed ? this.workerAfterQuota(state, pick.membership.id) : null;
          const excluded = state.nextSelection?.mode === "auto" && pool
            ? new Set([...context.triedMemberships, ...pool.exhaustedAccounts(pick.membership.id)])
            : undefined;
          const auto = excluded ? pool!.selectMembership({
            excludeIds: excluded, ...this.accountOptions(scored?.tier)
          }) : null;
          const destination = alternate?.membership ?? auto;
          if (destination) {
            pick = alternate ?? { kind: "auto" };
            const adapter = this.resolveAdapter(destination.adapter);
            routing = scored?.route(adapter.id);
            if (alternate) routing = this.pinnedRouting(alternate.target, routing, { ...options, prompt });
            const fallback = this.claudeFallbackMode(context.adapter.id, destination.adapter, context.permissionMode);
            context = this.withWorkerModel({ ...context, adapter, membership: destination, ...fallback,
              model: routing?.model ?? null, effort: routing?.effort ?? null,
              triedMemberships: new Set([...(excluded ?? context.triedMemberships), destination.id]) }, state, pick);
            reservation = this.reserveWorker(destination);
            continue;
          }
          await this.rollbackWorktree(context.taskId, context);
          if (this.stopRequested.has(context.taskId)) {
            if (!options.taskId) this.setTaskStatus(context.taskId, "failed");
            throw stoppedError(context.taskId);
          }
          return this.pauseStart(workspace, prompt, { ...options, taskId: context.taskId, onCreated: undefined }, pins);
        }
        const next = quota ? null : this.nextAfterMissingBinary(context, err, options.provider);
        if (!next) {
          // As above: startTask decides about a queued row that was stopped before its run existed.
          if (!quota && (!options.taskId || (err as { code?: string }).code !== "STOPPED")) this.setTaskStatus(context.taskId, "failed");
          this.assertNoUncertainRun(context.taskId);
          await this.rollbackWorktree(context.taskId, context);
          throw err;
        }
        ({ context, reservation } = next);
      }
    }
  }

  private pauseStart(workspace: Workspace, prompt: string, options: StartTaskOptions, pins: SkillPin[]): { task: Task; run: null } {
    const { repo } = this.deps;
    const result = repo.runInTransaction(() => {
      const task = options.taskId ? repo.getTask(options.taskId)! : this.createStartTask(workspace, prompt, options, pins, true);
      if (options.taskId) repo.models.setQueuedStart(task.id, options);
      return this.storeQuotaPause(task.id, { runId: null, checkpointId: null, commentId: null, instructions: [] });
    });
    options.onCreated?.(result.task);
    this.publishInbox(result);
    return { task: result.task, run: null };
  }

  private workerAfterQuota(state: SelectionState, accountId: string, limitedModel?: string): Extract<WorkerPick, { kind: "ready" }> | null {
    try {
      const pick = pickModel(this.deps.providerPool, state, "worker", accountId, limitedModel);
      return pick.kind === "ready" ? pick : null;
    } catch (err) {
      if ((err as { code?: string }).code !== "CONFLICT") throw err;
      return null;
    }
  }

  /**
   * Deletes the restore points of tasks that were merged long enough ago, so that their git refs do not keep
   * objects in the repository for good. Never throws.
   */
  async expireCheckpoints(now = Date.now()): Promise<void> {
    const { checkpoints, repo } = this.deps;
    if (!checkpoints) return;
    const before = now - MERGED_CHECKPOINT_DAYS * 24 * 60 * 60 * 1000;
    for (const task of repo.listTasks()) {
      if (this.stopped) return;
      if (task.status !== "done" || checkpoints.list(task.id).length === 0) continue;
      const merged = repo.listEventsByTask(task.id).findLast((event) => event.type === "merge.completed");
      if (!merged || Date.parse(merged.createdAt) > before) continue;
      try {
        await checkpoints.deleteAll(repo.getTaskWorkspace(task)!, task.id);
      } catch (err: unknown) {
        console.error(`[acp-daemon] old restore points of ${task.id} could not be deleted:`, err);
      }
    }
  }

  /** Starts a new task with the files of a restore point. The task it was saved for stays as it is. */
  async rewind(checkpointId: string, input: RewindInput): Promise<{ task: Task; run: TaskRun | null }> {
    const checkpoint = this.deps.checkpoints?.get(checkpointId);
    if (!checkpoint) throw Object.assign(new Error("Restore point not found"), { code: "NOT_FOUND" });
    const source = this.deps.repo.getTask(checkpoint.taskId)!;
    if (["queued", "running", "verifying"].includes(source.status)) throw conflict("The task is still working. Stop it first.");
    const workspace = this.deps.repo.getTaskWorkspace(source)!;
    if (!(await verifyCommitExists(workspace.rootPath, checkpoint.commitSha))) {
      throw conflict("This restore point is no longer available.");
    }
    // Checked here, so that no failed task is left behind for it.
    if (await this.deps.worktreeManager.isDirty(workspace.rootPath)) {
      throw conflict("The repository has uncommitted changes. Commit or stash them first.");
    }
    return this.startOrQueue(workspace, input.prompt, {
      profile: input.profile ?? source.profile,
      permissionMode: input.permissionMode ?? "auto_edit",
      membershipId: input.membershipId,
      selection: input.selection ?? this.deps.repo.models.readTask(source.id).selection,
      chatSessionId: source.chatSessionId ?? undefined,
      fromCheckpoint: { id: checkpoint.id, commitSha: checkpoint.commitSha },
      pinnedSkills: this.deps.repo.skills.listTaskSkills(source.id)
    });
  }

  /** Throws BAD_REQUEST when the comment has no room beside the task's skills. */
  async checkCommentFits(task: Task, comment: CommentText): Promise<void> {
    const workspace = this.deps.repo.getTaskWorkspace(task);
    if (workspace) requireCommentFits(comment, selectedBlock(await this.taskSkills({ taskId: task.id, workspace }) ?? []));
  }

  async runDiffCommentFix(taskId: string, commentId: string): Promise<{ run: TaskRun; comment: DiffComment }> {
    const task = this.followUpTask(taskId);
    const comment = this.deps.repo.getDiffComment(commentId);
    if (!comment || comment.taskId !== taskId) throw new Error(`Comment ${commentId} not found`);
    const { run } = await this.runFollowUp(taskId, {
      prompt: buildDiffCommentPrompt(comment, task.prompt),
      permissionMode: comment.externalId ? "auto_edit" : (task.permissionMode ?? "auto_edit"),
      diffCommentId: commentId
    });
    return { run, comment: this.deps.repo.getDiffComment(commentId)! };
  }

  private followUpTask(taskId: string): Task {
    const task = this.deps.repo.getTask(taskId);
    if (!task) throw Object.assign(new Error(`Task ${taskId} not found`), { code: "NOT_FOUND" });
    // startTask is still bootstrapping while the task is queued or running without an active process.
    if (this.isBusy(taskId) || ["queued", "running", "verifying", "needs_approval"].includes(task.status)) {
      throw conflict(`Task ${taskId} is busy`);
    }
    return task;
  }

  async runFollowUp(taskId: string, input: { prompt: string; permissionMode: PermissionMode; diffCommentId?: string }): Promise<{ run: TaskRun }> {
    const task = this.followUpTask(taskId);
    const { prompt: rawPrompt, permissionMode, diffCommentId } = input;
    const comment = diffCommentId === undefined ? null : this.deps.repo.getDiffComment(diffCommentId);
    if (diffCommentId !== undefined && comment?.taskId !== taskId) throw new Error(`Comment ${diffCommentId} not found`);
    const { worktreePath, branchName } = task;
    // Checked before provider selection: spawning in a missing cwd raises ENOENT and would blame the provider.
    if (!worktreePath || !fs.existsSync(worktreePath)) throw conflict("Task worktree directory does not exist");
    const workspace = this.deps.repo.getTaskWorkspace(task);
    if (!workspace) throw new Error(`Workspace ${task.workspaceId} not found`);

    return this.withTransition(taskId, async () => {
      const skills = await this.taskSkills({ taskId, workspace }) ?? [];
      const chosen = selectedBlock(skills);
      // Also for a resumed session, as a failover would need both. Before anything changes, so the task stays as it is.
      if (comment) requireCommentFits(comment, chosen);
      else if (promptCost(rawPrompt) > roomBefore(chosen) - 2 * CUT_MARK) {
        throw conflict("The failed checks and the selected skills do not fit in the prompt. Select fewer checks.");
      }
      const acpConfig = loadAcpConfig(workspace.rootPath);
      const deniedAbsPaths = this.bootstrapManager.collectDeniedAbsPaths(workspace.rootPath, worktreePath, acpConfig);
      const lastRun = this.deps.repo.listTaskRuns(taskId).at(-1);
      const pool = this.deps.providerPool;
      const routed = lastRun ? this.deps.repo.insights.runRouting(lastRun.id) : null;
      const autoRouting = lastRun?.selection?.mode === "pinned" ? await this.scoreTask(workspace, rawPrompt, "quick_fix") : null;
      const state = this.deps.repo.models.readTask(taskId);
      const pick = this.readyWorker(state);
      const membership = pick.kind === "ready" ? pick.membership
        : pool?.selectMembership({ preferredId: lastRun?.membershipId ?? undefined, ...this.accountOptions(autoRouting?.tier ?? routed?.tier) }) ?? null;
      if (pool && !membership) throw new Error("No eligible provider membership is available");
      const adapter = this.resolveAdapter(membership?.adapter ?? lastRun?.provider ?? DEFAULT_ADAPTER_ID);
      const auto = autoRouting?.route(adapter.id);
      const context = this.withWorkerModel({
        taskId,
        // Carries the request into failover and steering handoff prompts.
        rawPrompt,
        // A fix run edits files, so a read-only profile constraint must not follow it.
        profile: "quick_fix",
        permissionMode: comment?.externalId ? "auto_edit" : permissionMode,
        followUpPermissionMode: comment ? undefined : permissionMode,
        workspace,
        worktreePath,
        branchName: branchName ?? "",
        adapter,
        membership,
        attemptHandoffs: 0,
        triedMemberships: new Set(membership ? [membership.id] : []),
        steering: [],
        acpConfig,
        deniedAbsPaths,
        diffCommentId: comment?.id ?? null,
        // A model name means nothing to another CLI.
        model: lastRun?.selection?.mode === "pinned" ? auto?.model ?? null : lastRun?.provider === adapter.id ? lastRun.model
          : this.deps.routingConfigLoader?.getConfig().tierModels[adapter.id]?.[routed?.tier ?? "balanced"] ?? null,
        effort: lastRun?.selection?.mode === "pinned" ? auto?.effort ?? null : lastRun?.effort ?? null,
        tier: auto?.tier ?? routed?.tier ?? "balanced",
        score: auto?.score ?? routed?.score ?? null,
        // Text from outside may ask for what the user once approved, so nothing carries over to its fix.
        approvedActions: comment && !comment.externalId ? this.approvedActions(taskId) : new Set<string>(),
        circuitBreaker: null,
        skipVerification: false,
        skills
      }, state, pick);
      const resumeSessionId = this.resumeSession(context, lastRun);

      const reservation = this.reserveWorker(membership);
      let slotOwnedHere = membership !== null;
      try {
        const pinned = pick.kind === "ready" || lastRun?.selection?.mode === "pinned";
        const handoff = !resumeSessionId && pinned ? lastRun?.id : undefined;
        let prompt: Pick<LaunchRequest, "promptText" | "catalog">;
        if (handoff) {
          prompt = await this.handoffPrompt(context, [], comment ? "Fix the review comment" : "Fix the selected pull request checks");
        } else {
          const catalog = resumeSessionId ? await this.resumedCatalog(context, lastRun?.id) : await this.catalogFor(context);
          const promptText = resumeSessionId ? rawPrompt : comment
            ? buildDiffCommentPrompt(comment, task.prompt, { chosen, catalog: catalog?.block })
            : [rawPrompt, chosen, catalog?.block].filter(Boolean).join("\n\n");
          prompt = { catalog, promptText };
        }
        slotOwnedHere = false;
        const run = await this.launchRun(context, { ...prompt, reservation, resumeSessionId, handoffFromRunId: handoff });
        // A short fix could end before the queue reaches the task, and be merged without anyone having queued it.
        const changed = this.deps.repo.getTask(taskId)!;
        if (changed.mergeQueuedAt) {
          this.deps.repo.setMergeQueuedAt(taskId, null);
          this.setTaskStatus(taskId, changed.status);
          this.emitEvent(taskId, null, "merge.failed", { summary: "Removed from the merge queue" });
        }
        if (comment) {
          this.emitEvent(taskId, run.id, "diff.commented", {
            summary: `${comment.filePath}:${comment.startLine}-${comment.endLine}`,
            commentId: comment.id
          });
        }
        if (this.stopRequested.has(taskId)) await this.killActive(taskId);
        return { run };
      } catch (err: unknown) {
        if (slotOwnedHere) pool!.releaseSlot(membership!.id);
        this.setTaskStatus(taskId, "failed");
        throw err;
      }
    });
  }

  private steerable(taskId: string): ActiveRun {
    if (this.transitioning.has(taskId)) throw conflict(`Task ${taskId} is already in transition`);
    const active = this.activeByTask.get(taskId);
    if (!active || active.stopMode !== "none") throw new Error(`Task ${taskId} has no active run to steer`);
    return active;
  }

  /** The frozen skills a waiting task starts with. */
  private async queuedSkills(taskId: string): Promise<FrozenSkill[]> {
    const workspace = this.deps.repo.getTaskWorkspace(this.deps.repo.getTask(taskId)!);
    if (!this.deps.skills || !workspace) return [];
    return (await this.deps.skills.pinned(this.deps.repo.skills.listTaskSkills(taskId), workspace)).skills;
  }

  /** The CLIs a waiting task can start with, as far as its saved choice says. Empty when Auto still decides. */
  private queuedAdapters(taskId: string): string[] {
    const { nextSelection, selection } = this.deps.repo.models.readTask(taskId);
    const choice = nextSelection ?? selection;
    const start = this.deps.repo.models.queuedStart(taskId);
    const accounts = choice.mode === "pinned"
      ? [choice.primary.accountId, choice.fallback?.accountId]
      : [start?.membershipId];
    const adapters = accounts.flatMap((id) => (id && this.deps.providerPool?.getMembership(id)?.adapter) || []);
    return adapters.length ? adapters : start?.provider ? [start.provider] : [];
  }

  /** A first prompt that is too long is cut at the end, where the notes are, so refuse a note that would not arrive. */
  private requireQueuedNoteFits(taskId: string, note: string, skills: FrozenSkill[]): void {
    const task = this.deps.repo.getTask(taskId);
    const workspace = task && this.deps.repo.getTaskWorkspace(task);
    if (!task || !workspace) return;
    const profile = task.profile ?? "quick_fix";
    const saved = `${task.prompt}\n\nAdditional instruction:\n${note}`;
    const { text, dirs } = expandAttachmentRefs(saved, this.deps.dataDir, workspace.id);
    const commands = profile === "cross_review" ? [] : approvedVerifyCommands(workspace);
    const required = [TASK_PROFILES[profile].promptPrefix + text, selectedBlock(skills)].filter(Boolean).join("\n\n");
    const ask = this.deps.repo.models.queuedStart(taskId)?.permissionMode === "ask";
    // What the launch adds for that CLI: Codex gets no test hint and no folder arguments.
    const extra = (adapter: string) => adapter === "codex-cli" ? 0 : attachmentArgvCost(dirs) +
      promptCost([adapter === "antigravity-cli" ? AGY_HINT : "", commands.length && !(adapter === "antigravity-cli" && ask) ? testHint(commands) : ""]
        .filter(Boolean).map((block) => `\n\n${block}`).join(""));
    const adapters = this.queuedAdapters(taskId);
    const overhead = Math.max(...(adapters.length ? adapters : ["claude-code"]).map(extra));
    // The skill allowance counts the saved text, as the start does.
    const overBudget = skills.length > 0 && skillBudget({ profile, task: saved, skills }).over;
    if (overBudget || promptCost(required) + overhead > MAX_PROMPT_CHARS) {
      throw conflict("The note does not fit in this waiting task's prompt. Shorten the note.");
    }
  }

  /** A new session gets the note and the chosen skills together. Checked before the running one is stopped. */
  private requireHandoffNoteFits(active: ActiveRun, note: string, skills: FrozenSkill[], selection?: ModelSelection): void {
    const chosen = selectedBlock(skills);
    if (!chosen) return;
    const { taskId, workspace, rawPrompt, modelChoice } = active.context;
    const stored = this.deps.repo.models.readTask(taskId);
    const pick = this.workerPick(selection ? { ...stored, nextSelection: selection } : stored);
    let next = active.context;
    if (pick.kind !== "auto") {
      next = { ...next, adapter: this.resolveAdapter(pick.membership.adapter), membership: pick.membership, model: pick.target.model };
    }
    // Leaving a pinned model routes again, so that session is not resumed either.
    const repicked = pick.kind === "auto" && modelChoice?.pick.kind === "ready";
    if (!repicked && this.resumeSession(next, this.deps.repo.getTaskRun(active.runId) ?? undefined)) return;
    const expanded = expandAttachmentRefs(note, this.deps.dataDir, workspace.id);
    const dirs = [...expandAttachmentRefs(rawPrompt, this.deps.dataDir, workspace.id).dirs, ...expanded.dirs];
    const overhead = next.adapter.id === "codex-cli" ? 0
      : promptCost(launchHints(next, workspace).coreHint) + attachmentArgvCost([...new Set(dirs)]);
    if (promptCost(expanded.text) + overhead > roomBefore(chosen) - 2 * CUT_MARK) {
      throw conflict("The note and the selected skills do not fit in a new session. Shorten the note.");
    }
  }

  /** `skills` are added to the task. A later handoff needs all of its skills, so all of them must fit. */
  async steerTask(taskId: string, instruction: string, skills: SkillRef[] = [], selection?: ModelSelection): Promise<{ runId: string | null }> {
    const { repo } = this.deps;
    if (this.deletingTasks.has(taskId)) throw conflict("The task is being deleted.");
    if (repo.getTask(taskId)?.status === "queued" && !this.transitioning.has(taskId) && !this.activeByTask.has(taskId)) {
      if (skills.length || selection) throw conflict("Skills and models can be changed once the task starts.");
      // Await only for a task with skills: without one the note is saved before the caller continues.
      const frozen = repo.skills.listTaskSkills(taskId).length ? await this.queuedSkills(taskId) : [];
      // Read after that await: another note or the scheduler may have moved the task on.
      // The scheduler reads the prompt and registers its transition synchronously.
      if (this.transitioning.has(taskId) || this.activeByTask.has(taskId)) throw conflict("The task already moved on. Send the note again.");
      this.requireQueuedNoteFits(taskId, instruction, frozen);
      const { task, event } = repo.runInTransaction(() => {
        repo.appendTaskPrompt(taskId, instruction);
        const event = repo.appendEvent({ taskId, runId: null, type: "run.steered", payload: { summary: instruction }, logOffset: null });
        return { task: repo.getTask(taskId)!, event };
      });
      this.broadcast({ kind: "task.updated", task });
      this.broadcast({ kind: "event", event });
      return { runId: null };
    }

    const active = this.steerable(taskId);
    let addedSkills: FrozenSkill[] = [];
    const withAdded = <T extends SkillRef>(known: T[]) => mergeByName<T | FrozenSkill>(known, addedSkills);
    if (skills.length && this.deps.skills) {
      // Before the run is stopped, so that a refusal changes nothing.
      const { workspace, profile, rawPrompt, steering, skills: known } = active.context;
      addedSkills = await this.deps.skills.resolve(skills, workspace);
      if (this.activeByTask.get(taskId)?.runId !== active.runId) throw conflict("The task already moved on. Send the note again.");
      this.steerable(taskId);
      if (skillBudget({ profile, task: [rawPrompt, ...steering, instruction].join("\n"), skills: withAdded(known) }).over) throw skillsDoNotFit("Remove one or shorten the note");
    }
    if (active.context.skills.length || addedSkills.length) {
      const known = await this.taskSkills(active.context) ?? active.context.skills;
      if (this.activeByTask.get(taskId)?.runId !== active.runId) throw conflict("The task already moved on. Send the note again.");
      this.steerable(taskId);
      this.requireHandoffNoteFits(active, instruction, withAdded(known) as FrozenSkill[], selection);
    }

    return this.withTransition(taskId, async () => {
      const stored = this.deps.repo.models.readTask(taskId);
      const state = selection ? { ...stored, nextSelection: selection } : stored;
      const pending = this.workerPick(state);
      if (pending.kind === "wait" && pending.membership.id !== active.context.membership?.id) {
        throw conflict("The selected account is busy.");
      }
      active.stopMode = "steer";
      try {
        await this.killRun(active);
      } catch (err: unknown) {
        active.stopMode = "none";
        throw err;
      }
      await active.closedPromise;
      if (this.stopRequested.has(taskId)) {
        this.setTaskStatus(taskId, "failed");
        throw new Error(`Task ${taskId} was stopped during steering`);
      }

      let context: RunContext = { ...active.context, steering: [...active.context.steering, instruction] };
      // Reserve before the next await so another task cannot take the slot while the diff is collected.
      let slotOwnedHere = false;
      try {
        const pool = this.deps.providerPool;
        const pick = this.readyWorker(state);
        const wasPinned = active.context.modelChoice?.pick.kind === "ready";
        if (pick.kind === "ready") {
          context = { ...context, adapter: this.resolveAdapter(pick.membership.adapter), membership: pick.membership };
        } else if (wasPinned) {
          const scored = await this.scoreTask(context.workspace, context.rawPrompt, context.profile);
          const membership = pool?.selectMembership(this.accountOptions(scored?.tier)) ?? null;
          if (pool && !membership) throw noMembership("No eligible provider membership is available");
          const adapter = this.resolveAdapter(membership?.adapter ?? DEFAULT_ADAPTER_ID);
          const auto = scored?.route(adapter.id);
          context = { ...context, membership, adapter, model: auto?.model ?? null, effort: auto?.effort ?? null,
            tier: auto?.tier ?? "balanced", score: auto?.score ?? null, attemptHandoffs: 0,
            triedMemberships: new Set(membership ? [membership.id] : []) };
        }
        context = this.withWorkerModel(context, state, pick);
        const reservation = this.reserveWorker(context.membership);
        slotOwnedHere = context.membership !== null;
        this.emitEvent(taskId, active.runId, "run.steered", { summary: instruction });
        const previous = this.deps.repo.getTaskRun(active.runId) ?? undefined;
        const resumeSessionId = this.resumeSession(context, previous);
        if (addedSkills.length) this.deps.repo.skills.saveTaskSkills(taskId, withAdded<SkillPin>(this.deps.repo.skills.listTaskSkills(taskId)));
        context = await this.withTaskSkills(context);
        const prompt = resumeSessionId
          ? { promptText: [instruction, selectedBlock(addedSkills)].filter(Boolean).join("\n\n"), catalog: await this.resumedCatalog(context, active.runId) }
          : await this.handoffPrompt(context, active.recentLines, "User steering");

        slotOwnedHere = false;
        const run = await this.launchRun(context, { ...prompt, reservation, resumeSessionId, addedSkills,
          handoffFromRunId: !resumeSessionId && (pick.kind === "ready" || wasPinned) ? active.runId : undefined });
        if (this.stopRequested.has(taskId)) await this.killActive(taskId);
        return { runId: run.id };
      } catch (err: unknown) {
        // No continuation exists, so this is a real terminal failure rather than a transition.
        if (slotOwnedHere) this.deps.providerPool!.releaseSlot(context.membership!.id);
        this.setTaskStatus(taskId, "failed");
        throw err;
      }
    });
  }

  async stopTask(taskId: string): Promise<boolean> {
    const dequeued = this.dequeueMerge(taskId);
    if (this.transitioning.has(taskId)) {
      this.stopRequested.add(taskId);
      this.startAborts.get(taskId)?.abort();
      await this.transitions.get(taskId)?.catch(() => {});
      return this.activeByTask.has(taskId) ? this.killActive(taskId) : true;
    }
    const task = this.deps.repo.getTask(taskId);
    // A task waiting for its turn has no process; failing it keeps the scheduler away.
    if (task?.status === "queued" && (task.specArtifactId || this.deps.repo.models.queuedStart(taskId)) && !this.activeByTask.has(taskId)) {
      this.setTaskStatus(taskId, "failed");
      return true;
    }
    return (await this.killActive(taskId)) || dequeued;
  }

  /** Checks consent before stopping anything. Stopping a run never implies permission to discard its files. */
  checkTaskDeletion(taskId: string, input: DeleteInput = {}): Task {
    const task = this.deps.repo.getTask(taskId);
    if (!task) throw Object.assign(new Error("Task not found"), { code: "NOT_FOUND" });
    if (this.deletingTasks.has(taskId)) throw conflict("The task is already being deleted.");
    if (task.status === "verifying" && task.mergeQueuedAt) throw conflict("A merge is in progress. Wait for it to finish before deleting the task.");
    if (!this.activeByTask.has(taskId) && !this.transitioning.has(taskId)) this.assertNoUncertainRun(taskId);
    const active = this.activeByTask.has(taskId) || this.transitioning.has(taskId) || ["running", "verifying"].includes(task.status);
    if (active && !input.stopRunning) throw conflict("The task is running. Confirm stopping it before deleting.");
    if ((task.worktreePath || task.status === "ready_to_merge") && !input.discardChanges) throw conflict("The task has changes. Confirm discarding them before deleting.");
    return task;
  }

  /** Throws, before anything is removed, for a folder whose removal is known to fail. */
  async assertTaskFilesRemovable(taskId: string): Promise<void> {
    const task = this.deps.repo.getTask(taskId);
    const workspace = task && this.deps.repo.getTaskWorkspace(task);
    if (!task?.worktreePath || !workspace) return;
    await this.deps.worktreeManager.assertRemovable(workspace.rootPath, task.worktreePath, task.branchName ?? "", true);
    if (await this.deps.worktreeManager.isLocked(task.worktreePath)) {
      throw conflict(`The worktree of task ${taskId} is locked. Unlock it with git worktree unlock and try again.`);
    }
  }

  /** Stops and cleans the task. The caller removes the row only after this resolves. */
  async prepareTaskDeletion(taskId: string, input: DeleteInput = {}): Promise<void> {
    this.checkTaskDeletion(taskId, input);
    this.deletingTasks.add(taskId);
    try {
      const task = this.deps.repo.getTask(taskId);
      if (!task) throw Object.assign(new Error("Task not found"), { code: "NOT_FOUND" });
      if (task.mergeQueuedAt || this.activeByTask.has(taskId) || this.transitioning.has(taskId) || ["queued", "running", "verifying"].includes(task.status)) {
        await this.stopTask(taskId);
        await this.transitions.get(taskId);
        if (this.activeByTask.has(taskId) || this.transitioning.has(taskId)) throw conflict("The task did not stop cleanly. Try again.");
        const current = this.deps.repo.getTask(taskId);
        if (current && ["queued", "running", "verifying"].includes(current.status)) {
          this.assertNoUncertainRun(taskId);
          this.setTaskStatus(taskId, "failed");
        }
      }
      await this.background.get(taskId);
      this.assertNoUncertainRun(taskId);
      if (this.deps.repo.getTask(taskId)?.worktreePath) {
        if (!input.discardChanges) throw conflict("The task now has changes. Confirm discarding them before deleting.");
        // The deletion lock already excludes other transitions.
        await this.finishDiscard(taskId);
      }
    } catch (err) {
      this.deletingTasks.delete(taskId);
      throw err;
    }
  }

  releaseTaskDeletion(taskId: string): void {
    this.deletingTasks.delete(taskId);
  }

  isTaskBeingDeleted(taskId: string): boolean {
    return this.deletingTasks.has(taskId);
  }

  /** Keeps the merge queue from starting these tasks until the returned function is called. */
  holdMerges(taskIds: string[]): () => void {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    for (const id of taskIds) this.mergeHolds.set(id, held);
    return () => {
      for (const id of taskIds) this.mergeHolds.delete(id);
      release();
    };
  }

  mergeHold(taskId: string): Promise<void> | undefined {
    return this.mergeHolds.get(taskId);
  }

  /** For a task that waits in the merge queue. The queue skips it once the flag is gone; one being tested is "verifying". */
  private dequeueMerge(taskId: string): boolean {
    const task = this.deps.repo.getTask(taskId);
    if (!task?.mergeQueuedAt || task.status !== "ready_to_merge") return false;
    this.deps.repo.setMergeQueuedAt(taskId, null);
    this.setTaskStatus(taskId, "ready_to_merge");
    this.emitEvent(taskId, null, "merge.failed", { summary: "Removed from the merge queue" });
    return true;
  }

  async stopAll(): Promise<void> {
    const ids = new Set([...this.activeByTask.keys(), ...this.transitioning]);
    this.stopped = true;
    this.stoppingAll = true;
    try {
      await Promise.all(Array.from(ids, (id) => this.stopTask(id)));
    } finally {
      this.stoppingAll = false;
    }
  }

  private async killActive(taskId: string): Promise<boolean> {
    const active = this.activeByTask.get(taskId);
    if (!active) return false;
    if (active.stopMode !== "pause_inbox") active.stopMode = "user";
    await this.killRun(active);
    await active.closedPromise;
    return true;
  }

  private async killRun(run: ActiveRun): Promise<void> {
    if (!run.exited) await killProcessTree(run.pid, 600);
  }

  private withTransition<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    if (this.deletingTasks.has(taskId)) return Promise.reject(conflict("The task is being deleted."));
    this.transitioning.add(taskId);
    const pending = this.background.get(taskId);
    const transition = (pending ? pending.then(fn) : fn()).finally(() => {
      this.transitioning.delete(taskId);
      this.transitions.delete(taskId);
      this.stopRequested.delete(taskId);
    });
    this.transitions.set(taskId, transition);
    return transition;
  }

  /** Whether something is being done with the task right now. */
  isBusy(taskId: string): boolean {
    return this.deletingTasks.has(taskId) || this.transitions.has(taskId) || this.activeByTask.has(taskId);
  }

  /** Runs fn unless the task is busy. Whatever is done with the task meanwhile starts after it. */
  async runInBackground(taskId: string, fn: () => Promise<void>): Promise<void> {
    if (this.isBusy(taskId) || this.background.has(taskId)) return;
    const work = fn();
    this.background.set(taskId, work.catch(() => {}).finally(() => this.background.delete(taskId)));
    await work;
  }

  /** Waits for the task's current transition, then runs fn as one: other actions on the task are refused or wait. */
  async runExclusive<T>(taskId: string, fn: (stopRequested: () => boolean) => Promise<T>): Promise<T> {
    while (this.transitions.has(taskId)) await this.transitions.get(taskId)!.catch(() => {});
    return this.withTransition(taskId, () => fn(() => this.stopRequested.has(taskId)));
  }

  private async prepareWorktree(
    workspace: Workspace,
    prompt: string,
    profile: TaskProfileId,
    adapter: AdapterContract,
    membership: ProviderMembershipConfig | null,
    options: StartTaskOptions = {},
    skills: FrozenSkill[] = [],
    quotaClaim?: QuotaClaim
  ): Promise<RunContext> {
    const { onCreated, taskId, fromCheckpoint } = options;
    const task = taskId
      ? this.deps.repo.getTask(taskId)!
      : this.createStartTask(workspace, prompt, options, skills);
    const permissionMode = options.permissionMode ?? task.permissionMode ?? "auto_edit";
    // A crash during an earlier start leaves a worktree and branch that would block this one.
    if (task.worktreePath) {
      const failure = await this.rollbackWorktree(task.id, { workspace, worktreePath: task.worktreePath,
        branchName: task.branchName ?? "", acpConfig: loadAcpConfig(workspace.rootPath) });
      if (failure) throw failure;
    }
    onCreated?.(task);
    const abort = new AbortController();
    this.startAborts.set(task.id, abort);
    if (this.stopRequested.has(task.id)) abort.abort();
    let created: { worktreePath: string; branchName: string; acpConfig: AcpProjectConfig | null } | null = null;
    try {
      if (task.prHeadOid) {
        await this.deps.worktreeManager.fetchPullRequestHead(workspace.rootPath, task.prNumber!, task.prHeadOid);
      }
      const { worktreePath, branchName } = await this.deps.worktreeManager.createWorktree({
        repoPath: workspace.rootPath,
        baseBranch: task.prHeadOid ?? fromCheckpoint?.commitSha ?? workspace.mainBranch,
        taskId: task.id,
        worktreeRoot: path.join(this.deps.dataDir, "worktrees", workspace.id)
      });
      this.deps.repo.setTaskWorktree(task.id, worktreePath, branchName);
      created = { worktreePath, branchName, acpConfig: null };
      // Before the bootstrap: the snapshot commit must never be on a branch that could be merged.
      if (fromCheckpoint) await this.deps.worktreeManager.unstageSnapshot(worktreePath);
      const acpConfig = loadAcpConfig(workspace.rootPath);
      created.acpConfig = acpConfig;
      writePrivateJson(this.startConfigFile(workspace.id, task.id), acpConfig);
      await this.allocatePort(task.id);
      const boot = await this.bootstrapManager.apply({
        repoPath: workspace.rootPath,
        worktreePath,
        config: acpConfig,
        allowCommands: commandsApproved(workspace, acpConfig),
        taskEnv: this.taskEnv(task.id),
        signal: abort.signal
      });
      if (boot.warnings.length > 0) this.warnOnce(task.id, boot.warnings.join("\n"));
      return {
        taskId: task.id,
        rawPrompt: prompt,
        profile,
        permissionMode,
        workspace,
        worktreePath,
        branchName,
        adapter,
        membership,
        attemptHandoffs: 0,
        triedMemberships: new Set(membership ? [membership.id] : []),
        steering: [],
        acpConfig,
        deniedAbsPaths: boot.deniedAbsPaths,
        diffCommentId: null,
        model: null,
        effort: null,
        tier: "balanced",
        score: null,
        approvedActions: new Set<string>(),
        circuitBreaker: null,
        skipVerification: false,
        skills
      };
    } catch (err: unknown) {
      const stopped = this.stopRequested.has(task.id);
      const error = stopped ? stoppedError(task.id) : toError(err);
      // Also for a row that only waits: the user has to know what holds it back.
      if (!stopped && !quotaClaim) this.recordStartFailure(task.id, err);
      if (stopped) {
        // As in startRun.
        if (!taskId) this.setTaskStatus(task.id, "failed");
      } else if (!quotaClaim && !(taskId && ["REPO_DIRTY", "UNLANDED"].includes((err as { code?: string }).code ?? ""))) {
        // A queued DAG row waits out a dirty repo or a leftover branch instead of failing.
        this.emitEvent(task.id, null, "run.error", { message: error.message, code: "WORKTREE_ERROR" });
        this.setTaskStatus(task.id, "failed");
      }
      if (created) await this.rollbackWorktree(task.id, { ...created, workspace });
      throw error;
    } finally {
      this.startAborts.delete(task.id);
    }
  }

  recordStartFailure(taskId: string, err: unknown): void {
    const { code, files, fileCount } = err as { code?: string; files?: string[]; fileCount?: number };
    const message = scrubSecretsAndPii(toError(err).message).text.slice(0, 500);
    const task = this.deps.repo.getTask(taskId);
    if (!task) return;
    // The lead reads this, so protected paths stay out, as in its own view of the repository.
    const shown = files && visiblePaths(this.deps.repo.getTaskWorkspace(task)!.rootPath, this.deps.dataDir, files).slice(0, 5);
    const failure: TaskFailure = {
      failureCode: code ?? "WORKTREE_ERROR",
      failureReason: code === "REPO_DIRTY" ? TASK_FAILURE_REASONS.REPO_DIRTY
        : code === "UNLANDED" ? message : TASK_FAILURE_REASONS.WORKTREE_ERROR,
      ...(shown && { failureFiles: shown, failureFileCount: fileCount })
    };
    if (task.failureCode === failure.failureCode && task.failureFileCount === failure.failureFileCount &&
        JSON.stringify(task.failureFiles) === JSON.stringify(failure.failureFiles)) return;
    this.deps.repo.setTaskFailure(taskId, failure);
    this.broadcast({ kind: "task.updated", task: this.deps.repo.getTask(taskId)! });
  }

  // The ports are not bound yet, so choosing and recording a block must not interleave with another start.
  private allocatePort(taskId: string): Promise<void> {
    return this.choosePortBlock((base) => this.deps.repo.setTaskPortBase(taskId, base));
  }

  private choosePortBlock(record: (base: number) => void): Promise<void> {
    const next = this.portAllocation.then(async () => {
      record(await allocatePortBlock([...this.deps.repo.listPortBases(), ...this.checkPorts]));
    });
    this.portAllocation = next.catch(() => {});
    return next;
  }

  /** <dataDir>/checks holds nothing but the checkouts that publishes test; nobody else puts anything there. */
  checkDir(name: string): string {
    return path.join(this.deps.dataDir, "checks", name);
  }

  /** A port block, task id and test database for one run of the checks. release gives them up and deletes the database. */
  async checkEnv(name: string): Promise<{ env: Record<string, string>; release: () => Promise<void> }> {
    let portBase = 0;
    await this.choosePortBlock((base) => this.checkPorts.add(portBase = base));
    return {
      env: buildTaskEnv({ taskId: name, portBase, dataDir: this.deps.dataDir }),
      release: async () => {
        this.checkPorts.delete(portBase);
        await removeFolder(path.join(this.deps.dataDir, "tmp", name));
      }
    };
  }

  private async removeLeftChecks(dirs: string[]): Promise<void> {
    const checkouts = this.deps.repo.listWorkspaces().map((workspace) => workspace.rootPath);
    for (const dir of dirs) {
      if (isWithin(dir, checkouts)) continue;
      await this.deps.worktreeManager.removeCheckout(dir)
        .catch((err: unknown) => console.error(`[acp-daemon] could not remove ${dir}:`, err));
    }
    for (const root of checkouts) {
      await this.deps.worktreeManager.pruneWorktrees(root)
        .catch((err: unknown) => console.error(`[acp-daemon] could not prune the worktrees of ${root}:`, err));
    }
  }

  private taskEnv(taskId: string): Record<string, string> {
    const portBase = this.deps.repo.getTask(taskId)?.portBase;
    return portBase ? buildTaskEnv({ taskId, portBase, dataDir: this.deps.dataDir }) : {};
  }

  /** For a finished task: its worktree, branch, port and temp files are no longer needed. */
  async removeTaskWorktree(taskId: string, acpConfig: AcpProjectConfig | null): Promise<void> {
    const task = this.deps.repo.getTask(taskId)!;
    if (!task.worktreePath) return;
    const workspace = this.deps.repo.getTaskWorkspace(task)!;
    await this.rollbackWorktree(taskId, { workspace, worktreePath: task.worktreePath,
      branchName: task.branchName ?? "", acpConfig });
    this.broadcast({ kind: "task.updated", task: this.deps.repo.getTask(taskId)! });
  }

  /**
   * The user's "delete this task's changes": folder and branch go, also with commits that are nowhere else.
   * Rejects with code CONFLICT while the task is at work, and when anything of the folder is left.
   */
  async discardTask(taskId: string): Promise<Task> {
    this.discardableTask(taskId);
    // A run paused for approval may still be on its way out. Not inside runExclusive: this waits for transitions itself.
    await this.waitForPausedRun(taskId);
    return this.runExclusive(taskId, () => this.finishDiscard(taskId));
  }

  private discardableTask(taskId: string): Task & { worktreePath: string } {
    const task = this.deps.repo.getTask(taskId);
    if (!task) throw Object.assign(new Error("Task not found"), { code: "NOT_FOUND" });
    if (["queued", "running", "verifying"].includes(task.status) || this.activeByTask.get(taskId)?.stopMode === "none") {
      throw conflict("The task is still working. Stop it first.");
    }
    if (task.mergeQueuedAt) throw conflict("The task is waiting to be merged. Stop it first.");
    if (this.deps.repo.models.continuation(taskId)) this.assertNoUncertainRun(taskId);
    if (!task.worktreePath) throw conflict("The task has no files to delete.");
    return { ...task, worktreePath: task.worktreePath };
  }

  /**
   * The part of discardTask that a restart repeats. Runs inside runExclusive.
   * confirmedHead is what a restart read from the mark; without it the user has just confirmed the branch as it is now.
   */
  private async finishDiscard(taskId: string, confirmedHead?: string): Promise<Task> {
    const task = this.discardableTask(taskId);
    if (this.activeByTask.has(taskId)) throw conflict("The task is still working. Stop it first.");
    const workspace = this.deps.repo.getTaskWorkspace(task)!;
    let acpConfig: AcpProjectConfig | null = null;
    try {
      acpConfig = loadAcpConfig(workspace.rootPath);
    } catch (err: unknown) {
      // Only a fallback for the config the task was started with; a broken file must not keep the folder.
      console.error("[acp-daemon] .acp.yaml cannot be read:", err);
    }
    const failure = await this.rollbackWorktree(taskId, { workspace, worktreePath: task.worktreePath,
      branchName: task.branchName ?? "", acpConfig }, true, confirmedHead);
    this.pausedByTask.delete(taskId);
    // Also after a failure: part of the folder may be gone, so nothing may merge or continue it.
    const { repo } = this.deps;
    const closed = repo.runInTransaction(() => {
      repo.models.setContinuation(taskId, null);
      repo.models.setQueuedStart(taskId, null);
      return repo.listInboxItems({ taskId, status: "pending" })
        .map((item) => repo.resolveInboxItem(item.id, "rejected", "Task changes deleted")!);
    });
    for (const item of closed) this.publishInboxResolved(item);
    // Not setTaskStatus: its listeners would wake the lead, which could start the deleted work again.
    const current = this.deps.repo.getTask(taskId)!;
    const updated = task.status === "done" ? current : this.deps.repo.updateTaskStatus(taskId, "failed")!;
    this.broadcast({ kind: "task.updated", task: updated });
    if (failure) throw conflict("The task's files could not be deleted. Close any program that uses them and try again.");
    // A merged task keeps them: cleaning up its folder does not undo its work.
    if (task.status !== "done") {
      await this.deps.checkpoints?.deleteAll(workspace, taskId)
        .catch((err: unknown) => console.error("[acp-daemon] restore points could not be deleted:", err));
    }
    this.emitEvent(taskId, null, "task.discarded", { summary: "Task changes deleted" });
    return updated;
  }

  /**
   * At startup: finishes the marked removals and deletes task folders that no task points at. Never throws.
   * A folder with a .git may hold work, so only a marked one is removed.
   */
  async retryPendingRemovals(): Promise<void> {
    // A Dirent of a link is no directory, so links are not followed.
    const folders = (dir: string) => fs.existsSync(dir)
      ? fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name))
      : [];
    // Listed before anything is awaited: a publish that starts meanwhile must keep its checkout.
    const checkRoot = this.checkDir("");
    let leftChecks: string[] = [];
    let leftCheckData: string[] = [];
    try {
      if (fs.lstatSync(checkRoot, { throwIfNoEntry: false })?.isDirectory()) leftChecks = folders(checkRoot);
      // By name, as the test database of a check may outlive its checkout.
      leftCheckData = folders(path.join(this.deps.dataDir, "tmp")).filter((dir) => CHECK_NAME_RE.test(path.basename(dir)));
    } catch (err: unknown) {
      console.error("[acp-daemon] could not list what is left of publish checks:", err);
    }

    for (const task of this.deps.repo.listTasks()) {
      const mark = this.removeMarkFile(task.workspaceId, task.id);
      if (!task.worktreePath || !fs.existsSync(mark)) continue;
      try {
        await this.runExclusive(task.id, async () => {
          // A removal runs cleanup commands, which must not outlive the daemon.
          if (this.stopped) return;
          const workspace = this.deps.repo.getTaskWorkspace(task);
          if (!workspace || !fs.existsSync(mark)) return;
          // Somebody worked in the folder after the removal failed; replaying it would delete that.
          if (await hasNewerFile(task.worktreePath!, fs.statSync(mark).mtimeMs)) {
            fs.rmSync(mark, { force: true });
            console.warn(`[acp-daemon] ${task.worktreePath} changed after its removal failed; it is kept`);
            return;
          }
          const [intent, head] = fs.readFileSync(mark, "utf8").split(" ");
          if (intent !== DISCARD_INTENT) return this.removeTaskWorktree(task.id, loadAcpConfig(workspace.rootPath));
          // A commit from staged changes leaves the files as they were, but the user never confirmed deleting it.
          const current = task.branchName ? await this.deps.worktreeManager.branchHead(workspace.rootPath, task.branchName) : null;
          if (current && current !== head) {
            fs.rmSync(mark, { force: true });
            console.warn(`[acp-daemon] ${task.branchName} may hold commits made after its discard was confirmed; it and ${task.worktreePath} are kept`);
            return;
          }
          await this.finishDiscard(task.id, head ?? "");
        });
      } catch (err: unknown) {
        console.error(`[acp-daemon] could not remove the work folder of ${task.id}:`, err);
      }
    }

    const root = path.join(this.deps.dataDir, "worktrees");
    try {
      const checkouts = this.deps.repo.listWorkspaces().map((workspace) => workspace.rootPath);
      const named = (dir: string, pattern: RegExp) => folders(dir).filter((child) => pattern.test(path.basename(child)));
      for (const dir of named(root, WORKSPACE_DIR_RE).flatMap((child) => named(child, TASK_DIR_RE))) {
        // The user may have put a checkout of their own here.
        if (isWithin(dir, checkouts)) continue;
        // By name, not by path: the data folder may have been moved since the task recorded it.
        const name = path.basename(dir).toLowerCase();
        const owned = this.deps.repo.listTasks().some((task) =>
          task.worktreePath && path.basename(task.worktreePath).toLowerCase() === name);
        if (owned || fs.existsSync(path.join(dir, ".git"))) continue;
        await removeFolder(dir).catch((err: unknown) => console.error(`[acp-daemon] could not remove ${dir}:`, err));
      }
      // Left by a service that stopped during the checks of a publish.
      if (leftChecks.length > 0) await this.removeLeftChecks(leftChecks);
      for (const dir of leftCheckData) {
        await removeFolder(dir).catch((err: unknown) => console.error(`[acp-daemon] could not remove ${dir}:`, err));
      }
    } catch (err: unknown) {
      console.error("[acp-daemon] work folder sweep failed:", err);
    }
  }

  private removeMarkFile(workspaceId: string, taskId: string): string {
    return path.join(this.deps.dataDir, "worktrees", workspaceId, `${taskId}${REMOVE_SUFFIX}`);
  }

  /** Whether dir is <dataDir>/worktrees/<workspace>/<task> and reached without a link. Nothing else is ever deleted. */
  private isTaskFolder(dir: string): boolean {
    const parts = path.relative(path.resolve(this.deps.dataDir, "worktrees"), path.resolve(dir)).split(path.sep);
    return parts.length === 2 && parts[0] !== ".." && !fs.lstatSync(path.dirname(dir), { throwIfNoEntry: false })?.isSymbolicLink();
  }

  /** The config the task was started with, or null if none was recorded or the record is damaged. */
  startConfig(workspaceId: string, taskId: string): AcpProjectConfig | null {
    try {
      return AcpProjectConfigSchema.nullable().parse(JSON.parse(fs.readFileSync(this.startConfigFile(workspaceId, taskId), "utf8")));
    } catch {
      return null;
    }
  }

  /** The config a task was started with. The user may change .acp.yaml, but cleanup must undo what the start did. */
  private startConfigFile(workspaceId: string, taskId: string): string {
    return path.join(this.deps.dataDir, "worktrees", workspaceId, `${taskId}${START_CONFIG_SUFFIX}`);
  }

  /**
   * Links are removed before the worktree so removal can never follow one into the parent repo.
   * Returns the error when the worktree could not be removed. acpConfig is only used if the start recorded none or the record is damaged.
   */
  private async rollbackWorktree(
    taskId: string,
    target: Pick<RunContext, "workspace" | "worktreePath" | "branchName" | "acpConfig">,
    discardCommits = false,
    confirmedHead?: string
  ): Promise<Error | null> {
    const { workspace, worktreePath, branchName } = target;
    const configFile = this.startConfigFile(workspace.id, taskId);
    let failure: Error | null = null;
    // A leftover still working in the folder would make Windows refuse the removal.
    await this.leftovers.get(taskId);
    this.leftovers.delete(taskId);
    const mark = this.removeMarkFile(workspace.id, taskId);
    let intent = "";
    try {
      if (discardCommits) {
        // Set first, so that the mark still says discard when the head cannot be read.
        intent = DISCARD_INTENT;
        const head = confirmedHead ?? (branchName ? await this.deps.worktreeManager.branchHead(workspace.rootPath, branchName) : null);
        if (head) intent += ` ${head}`;
      }
      fs.mkdirSync(path.dirname(mark), { recursive: true });
      fs.writeFileSync(mark, intent);
      // First: a refused removal must not have run the cleanup commands, as a waiting task is retried again and again.
      await this.deps.worktreeManager.assertRemovable(workspace.rootPath, worktreePath, branchName, discardCommits);
      await this.deps.closeTerminals?.(taskId);
      let { acpConfig } = target;
      let isDamaged = false;
      if (fs.existsSync(configFile)) {
        try {
          acpConfig = AcpProjectConfigSchema.nullable().parse(JSON.parse(fs.readFileSync(configFile, "utf8")));
        } catch (err: unknown) {
          isDamaged = true;
          console.error(`[acp-daemon] ${configFile} is damaged; using the current config:`, err);
        }
      }
      await this.bootstrapManager.cleanup({
        worktreePath,
        config: acpConfig,
        allowCommands: commandsApproved(workspace, acpConfig),
        taskEnv: this.taskEnv(taskId),
        allLinks: isDamaged
      });
      await this.deps.worktreeManager.removeWorktree(workspace.rootPath, worktreePath, branchName, true, discardCommits);
      // An earlier removal that failed half way leaves a folder git no longer knows.
      if (this.isTaskFolder(worktreePath)) await removeFolder(worktreePath);
      // The user is told the files are deleted, so they must be.
      if (discardCommits && fs.existsSync(worktreePath)) throw new Error(`${worktreePath} is still there`);
      this.deps.repo.clearTaskWorktree(taskId);
      fs.rmSync(configFile, { force: true });
      fs.rmSync(mark, { force: true });
    } catch (err: unknown) {
      failure = toError(err);
      console.error("[acp-daemon] worktree rollback failed:", err);
      try {
        // Kept for its commits, and from here on the user's to remove.
        if ((err as { code?: string }).code === "UNLANDED") fs.rmSync(mark, { force: true });
        // Dates the mark at the failure: what changes in the folder later is not this removal's doing.
        else fs.writeFileSync(mark, `${intent} ${new Date().toISOString()}`.trim());
      } catch (markErr: unknown) {
        console.error("[acp-daemon] could not update the removal mark:", markErr);
      }
    }
    try {
      // Released even when the worktree is still held open. Port first: a locked test database must not keep it reserved.
      this.deps.repo.setTaskPortBase(taskId, null);
      fs.rmSync(path.join(this.deps.dataDir, "tmp", taskId), { recursive: true, force: true });
    } catch (err: unknown) {
      console.error("[acp-daemon] task temp cleanup failed:", err);
    }
    return failure;
  }

  /** Reserves the next membership when a launch failed because its CLI is missing. */
  private nextAfterMissingBinary(
    context: RunContext, err: unknown, adapterFilter?: string
  ): { context: RunContext; reservation: WorkerReservation | undefined } | null {
    const pool = this.deps.providerPool;
    if (context.modelChoice?.pick.kind === "ready" || !pool || !context.membership || !isMissingBinary(err, context.worktreePath)) return null;
    if (context.attemptHandoffs >= (this.deps.getMaxHandoffs?.() ?? pool.getMaxHandoffs())) return null;
    const next = pool.selectMembership({ adapterFilter, excludeIds: context.triedMemberships, ...this.accountOptions(context.tier) });
    if (!next) return null;
    const switched = this.switchMembership(context, next);
    return { context: switched, reservation: this.reserveWorker(next) };
  }

  private claudeFallbackMode(
    fromAdapterId: string | undefined,
    toAdapterId: string,
    mode: PermissionMode
  ): { permissionMode: PermissionMode; permissionDowngraded: boolean } {
    if (mode !== "full_auto" || fromAdapterId === "claude-code" || toAdapterId !== "claude-code") {
      return { permissionMode: mode, permissionDowngraded: false };
    }
    return { permissionMode: "auto_edit", permissionDowngraded: true };
  }

  private switchMembership(context: RunContext, next: ProviderMembershipConfig): RunContext {
    const fallback = this.claudeFallbackMode(context.adapter.id, next.adapter, context.permissionMode);
    return {
      ...context,
      adapter: this.resolveAdapter(next.adapter),
      membership: next,
      ...fallback,
      model: next.adapter === context.adapter.id ? context.model : this.deps.routingConfigLoader?.getConfig().tierModels[next.adapter]?.[context.tier] ?? null,
      attemptHandoffs: context.attemptHandoffs + 1,
      triedMemberships: new Set([...context.triedMemberships, next.id])
    };
  }

  /** The caller acquires the membership slot; this method releases it on every exit path. */
  private async launchRun(context: RunContext, request: LaunchRequest): Promise<TaskRun> {
    context = { ...context, circuitBreaker: this.newCircuitBreaker(), pauseReason: undefined };
    const { taskId, adapter, membership, worktreePath, branchName, workspace, modelChoice } = context;
    const resumeSessionId = adapter.capabilities.supportsSessionResume ? request.resumeSessionId : null;
    const { repo } = this.deps;
    const choice = modelChoice && (modelChoice.state.nextSelection ?? modelChoice.state.selection);
    const releaseSlot = () => {
      if (membership) this.deps.providerPool!.releaseSlot(membership.id);
    };
    const readOnly = context.profile === "cross_review";
    const agyReadOnly = adapter.id === "antigravity-cli" && (readOnly || context.permissionMode === "ask");
    const preparePrompt = () => {
      // Read again: the user may have changed folder access or command approval since the task started.
      const currentWorkspace = repo.getTaskWorkspace(repo.getTask(taskId)!) ?? workspace;
      const { testCommands, coreHint } = launchHints(context, currentWorkspace);
      const expand = (text: string) => expandAttachmentRefs(text, this.deps.dataDir, workspace.id);
      const { text: promptText, dirs } = expand(request.promptText);
      const requiredText = request.requiredPromptText && expand(request.requiredPromptText).text;
      const attachmentDirs = [...new Set([...(request.attachmentDirs ?? []), ...dirs])];
      const requiredCost = promptCost(requiredText ?? promptText);
      const coreHintCost = promptCost(coreHint);
      const attachmentCost = adapter.id === "codex-cli" ? 0 : attachmentArgvCost(attachmentDirs);
      if (requiredText && attachmentDirs.length && requiredCost + coreHintCost + attachmentCost > MAX_PROMPT_CHARS) {
        const error = new AttachmentPromptTooLarge();
        this.emitEvent(taskId, null, "run.error", { message: error.message, code: error.code });
        throw error;
      }
      return { currentWorkspace, testCommands, coreHint, coreHintCost, promptText, requiredText, requiredCost, attachmentDirs, attachmentCost };
    };
    let catalog: SkillCatalog | null;
    let readOnlyPaths: string[] | undefined;
    let launchIdentity: string | null = null;
    let prepared: ReturnType<typeof preparePrompt>;
    try {
      // An agent works in the folder again, so an earlier failed removal must not be repeated later.
      fs.rmSync(this.removeMarkFile(workspace.id, taskId), { force: true });
      catalog = request.catalog === undefined ? await this.catalogFor(context) : request.catalog;
      readOnlyPaths = await this.deps.skills?.readOnlyPaths();
      // No await from here until the process is spawned, so a stop cannot be missed in between.
      if (this.stopRequested.has(taskId)) throw stoppedError(taskId);
      if (request.quotaClaim) this.assertQuotaClaim(taskId, request.quotaClaim);
      if (membership) launchIdentity = this.deps.providerPool!.quotaIdentity(membership.id);
      if (membership && request.reservation && launchIdentity !== request.reservation.accountIdentity) {
        throw conflict("The selected account has changed. Try again.");
      }
      if (membership) {
        const current = this.deps.providerPool!.getMembership(membership.id);
        if (!current || current.adapter !== membership.adapter || current.binary !== membership.binary ||
            profileHomeOf(current) !== profileHomeOf(membership)) {
          throw conflict("The selected account, model or effort changed. Choose again.");
        }
      }
      // Auto chose before the handoff was prepared; the account may have run out since, and the pause must survive that.
      if (request.quotaClaim && membership && modelChoice?.pick.kind !== "ready" &&
          this.deps.providerPool!.checkAccount(membership.id, "worker",
            { reserved: true, reservedWindowStartedAt: request.reservation?.windowStartedAt }) !== "ready") {
        throw conflict("The selected account can no longer start this task.");
      }
      if (modelChoice?.pick.kind === "ready" && choice) {
        const pool = this.deps.providerPool!;
        const initial = request.isInitial && !request.quotaClaim;
        const initialBackup = initial && modelChoice.pick.slot === "fallback";
        const heldSlot = { reserved: true, reservedWindowStartedAt: request.reservation?.windowStartedAt };
        try {
          validateStoredSelection(pool, choice);
        } catch (err) {
          if (initial && (err as { code?: string }).code === "CONFLICT" &&
              (initialBackup || pool.checkTarget(modelChoice.pick.target, "worker", heldSlot) === "limited")) {
            throw new WorkerQuotaReached();
          }
          throw err;
        }
        const current = membership && pool.getMembership(membership.id);
        if (!membership || !current || !request.reservation || current.adapter !== membership.adapter || current.binary !== membership.binary ||
            launchIdentity !== request.reservation.accountIdentity ||
            profileHomeOf(current) !== profileHomeOf(membership) ||
            (context.effort && (adapter.effectiveEffort?.(context.model, context.effort) ?? context.effort) !== context.effort)) {
          throw conflict("The selected account, model or effort changed. Choose again.");
        }
        const availability = pool.checkTarget(modelChoice.pick.target, "worker", heldSlot);
        if (availability !== "ready") {
          if (availability === "limited" || initialBackup) throw new WorkerQuotaReached();
          throw conflict("The selected account can no longer start this task.");
        }
      }
      prepared = preparePrompt();
    } catch (err) {
      try {
        if ((request.quotaClaim || err instanceof AttachmentPromptTooLarge) && membership && request.reservation) {
          this.deps.providerPool!.refundRun(membership.id, request.reservation);
        }
      } catch (refundError: unknown) {
        console.error("[acp-daemon] returning the unused run failed:", refundError);
      } finally {
        releaseSlot();
      }
      throw err;
    }
    const quota = membership && quotaObserver(this.deps.providerPool!, membership, adapter, launchIdentity);
    const offered = catalog?.skills ?? [];

    const createRun = () => this.deps.repo.runInTransaction(() => {
      const r = this.deps.repo.createTaskRun({
        taskId,
        provider: adapter.id,
        pid: null,
        selection: choice,
        logPath: path.join(this.deps.dataDir, "runs", `${taskId}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.jsonl`),
        membershipId: membership?.id ?? null,
        handoffFromRunId: request.quotaHandoff ? null : request.handoffFromRunId ?? null,
        model: context.model,
        // What really runs. The context keeps what was asked for, which a later adapter may be able to honour.
        effort: context.effort && (adapter.effectiveEffort?.(context.model, context.effort) ?? context.effort)
      });
      this.deps.repo.setTaskFailure(taskId, null);
      this.deps.repo.setTaskRanWith(taskId, {
        provider: adapter.id,
        ...(membership && { accountId: membership.id, accountLabel: membership.label }),
        ...(context.model && { model: context.model })
      });
      if (context.score !== null && r.effort) {
        this.deps.repo.insights.saveRunRouting(r.id, { score: context.score, tier: context.tier, effort: r.effort });
      }
      if (this.deps.skills) {
        this.deps.repo.skills.saveRunSkills(r.id, [
          ...context.skills.map((skill) => ({ ...skill, selected: true })),
          ...offered.map((skill) => ({ ...skill, selected: false }))
        ]);
      }
      return r;
    });
    let created: ReturnType<typeof createRun>;
    try {
      created = createRun();
    } catch (err) {
      releaseSlot();
      throw err;
    }
    const tempRun = created;

    let settingsFile: string | undefined;
    let mcpConfigFile: string | undefined;
    let guardConfigFile: string | undefined;
    let restoreAgyMcp: (() => void) | undefined;
    const removeSettingsFile = () => {
      try {
        restoreAgyMcp?.();
      } catch (err: unknown) {
        console.error("[acp-daemon] restoring agy MCP config failed:", err);
      }
      restoreAgyMcp = undefined;
      for (const file of [settingsFile, mcpConfigFile, guardConfigFile]) {
        if (!file) continue;
        try {
          fs.unlinkSync(file);
        } catch {
          // Already gone
        }
      }
    };

    let writer: JsonlLogWriter | null = null;
    let settled = false;
    let resolveClosed: () => void = () => {};
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const failRun = async (err: Error, remainingPid?: number) => {
      if (settled) return;
      settled = true;
      this.activeByTask.delete(taskId);
      try {
        writer?.close();
      } catch {
        // Ignore double close
      }
      releaseSlot();
      removeSettingsFile();
      const code = (err as NodeJS.ErrnoException).code ?? "SPAWN_ERROR";
      if (membership && this.deps.providerPool && isMissingBinary(err, worktreePath)) {
        this.deps.providerPool.markUnavailable(membership.id, err.message);
      }
      repo.runInTransaction(() => {
        if (remainingPid !== undefined) repo.updateTaskRunPid(tempRun.id, remainingPid);
        repo.finishTaskRun(tempRun.id, remainingPid === undefined ? "failed" : "reconciled", null);
      });
      this.emitEvent(taskId, tempRun.id, "run.error", { message: err.message, code });
      resolveClosed();
    };
    const abortSpawned = async (pid: number, err: unknown) => {
      await killProcessTree(pid, 600).catch(() => {});
      // If it could not be stopped, retain the PID and prevent a second writer in the checkout.
      await failRun(toError(err), isProcessAlive(pid) ? pid : undefined);
    };

    let cmd;
    let child;
    let writesOutside = false;
    let spawnedAt = 0;
    try {
      writer = new JsonlLogWriter(tempRun.logPath);
      if (context.followUpPermissionMode || context.diffCommentId) {
        // Save the request before spawning so a fresh session can use it after a restart.
        const prompt = clampCliPrompt(scrubSecretsAndPii(context.rawPrompt).text);
        fs.writeFileSync(tempRun.logPath + FOLLOW_UP_PROMPT_SUFFIX, prompt, { encoding: "utf8", flag: "wx", mode: 0o600 });
      }
      const endpoint = adapter.capabilities.supportsMcpInjection ? this.deps.getMcpEndpoint?.() : null;
      const registry = this.skillRegistry();
      const tools = registry ? selectMcpTools(registry, context.profile) : null;
      const mcpBridge = endpoint ? buildMcpBridge(endpoint, "worker", workspace.id, undefined, tools ?? undefined, tempRun.id) : undefined;
      const { currentWorkspace, testCommands, coreHint, coreHintCost, promptText, requiredText, requiredCost, attachmentDirs, attachmentCost } = prepared;
      const { active: resolvedActive, warnings } = resolveActiveAttachedFolders(currentWorkspace.attachedFolders, {
        workspaceRoot: workspace.rootPath, dataDir: this.deps.dataDir, configDir: this.deps.configDir
      });
      const dirBudget = Math.max(0, Math.min(MAX_ATTACHED_DIR_CHARS, MAX_PROMPT_CHARS - requiredCost - coreHintCost - attachmentCost));
      const { fitted: active, skipped, argvCost: folderCost } = adapter.id === "codex-cli"
        ? { fitted: resolvedActive, skipped: [], argvCost: 0 }
        : fitAttachedFoldersForArgv(resolvedActive, dirBudget);
      const argvCost = folderCost + attachmentCost;
      for (const { label } of skipped) warnings.push(`Skipped attached folder "${label}": CLI argument budget exceeded.`);
      const codexReadOnlyDowngrade = adapter.id === "codex-cli" && !readOnly && context.permissionMode !== "ask" &&
        active.some((f) => f.access === "read-write");
      const forceReadOnly = readOnly || context.permissionMode === "ask" || adapter.id === "codex-cli";
      if (codexReadOnlyDowngrade) {
        this.warnOnce(taskId, "Codex cannot enforce protected-path deny rules inside writable attached folders; keeping attached folders read-only for this run.");
      }
      const attachedReadOnly = active.filter((folder) => forceReadOnly || folder.access === "read-only").map((folder) => folder.path);
      const effectiveReadOnlyPaths = [...new Set([...(readOnlyPaths ?? []), ...attachedReadOnly, ...attachmentDirs])];
      const writableDirs = forceReadOnly ? [] : active.filter((folder) => folder.access === "read-write").map((folder) => folder.path);
      writesOutside = writableDirs.length > 0;
      const deniedAbs = [
        ...daemonPrivatePaths(this.deps.dataDir), ...context.deniedAbsPaths,
        ...collectAttachedDeniedPaths(active, context.acpConfig)
      ];
      let shellGuardCommand: string | undefined;
      const worker = readOnly || agyReadOnly || context.permissionMode === "ask" ? undefined
        : { inspect: context.permissionMode !== "full_auto" };
      if (adapter.id === "claude-code" && worker) {
        guardConfigFile = path.join(this.deps.dataDir, "runs", `${tempRun.id}-guard.json`);
        const approvedCommandHashes = context.permissionMode === "full_auto" && context.approvedActions.size > 0
          ? repo.listInboxItems({ taskId, status: "approved" })
            .filter((item) => item.kind === "permission" && typeof item.payload.fingerprint === "string" && context.approvedActions.has(item.payload.fingerprint))
            .flatMap((item) => Array.isArray(item.payload.commandHashes)
              ? item.payload.commandHashes.filter((h): h is string => typeof h === "string")
              : [])
          : [];
        writePrivateJson(guardConfigFile, { deniedPaths: deniedAbs, readOnlyPaths: effectiveReadOnlyPaths, approvedCommandHashes, inspect: worker.inspect });
        const nodeBin = process.env.ACP_NODE_BIN ?? process.execPath;
        shellGuardCommand = `"${nodeBin}" "${resolveShellGuardEntry()}"`;
      }
      const settings = buildCliSettingsPayload(adapter.id, deniedAbs,
        mcpBridge
          ? {
              serverName: mcpBridge.serverName,
              readOnly: agyReadOnly || readOnly,
              ...(agyReadOnly
                ? { deniedServers: readAgyMcpServerNames({ cwd: worktreePath, exclude: mcpBridge.serverName }) }
                : {})
            }
          : agyReadOnly ? { readOnly: true } : undefined,
        effectiveReadOnlyPaths, testCommands, shellGuardCommand, worker);
      // A long prompt is cut at its end, so optional folder listings only appear if they fit beside task instructions.
      const attachedPrompt = formatAttachedFoldersPrompt(active, forceReadOnly);
      const attachedHint = attachedPrompt ? `\n\n${attachedPrompt}` : "";
      const includeAttachedHint = attachedHint && requiredCost + coreHintCost + promptCost(attachedHint) + argvCost <= MAX_PROMPT_CHARS;
      if (attachedHint && !includeAttachedHint) {
        warnings.push("Omitted attached folder list from prompt to preserve task instructions.");
      }
      if (warnings.length > 0) this.warnOnce(taskId, warnings.join("\n"));
      const hint = includeAttachedHint ? `${coreHint}${attachedHint}` : coreHint;
      const hintCost = promptCost(hint);
      if (settings) {
        settingsFile = path.join(this.deps.dataDir, "runs", `${tempRun.id}-settings.json`);
        writePrivateJson(settingsFile, settings);
      }
      if (mcpBridge && adapter.id === "antigravity-cli") restoreAgyMcp = writeAgyMcpConfig(worktreePath, mcpBridge);
      if (mcpBridge && adapter.id === "claude-code") {
        mcpConfigFile = path.join(this.deps.dataDir, "runs", `${tempRun.id}-mcp.json`);
        writePrivateJson(mcpConfigFile, mcpConfigPayload(mcpBridge));
      }
      const promptLimit = Math.max(4_000, MAX_PROMPT_CHARS - hintCost - argvCost);
      const body = requiredText && requiredCost <= promptLimit && promptText.startsWith(requiredText)
        ? (promptCost(promptText) <= promptLimit
            ? promptText
            : (() => {
                const spare = promptLimit - requiredCost;
                return spare > 22 ? requiredText + clampCliPrompt(promptText.slice(requiredText.length), spare) : requiredText;
              })())
        : clampCliPrompt(promptText, promptLimit);
      const addDirs = this.deps.skills || active.length > 0 || attachmentDirs.length > 0
        ? [...new Set([...skillDirs(context.skills, offered), ...active.map((folder) => folder.path), ...attachmentDirs])]
        : undefined;
      const input = {
        mcpConfigFile, mcpBridge,
        cwd: worktreePath,
        prompt: body + hint,
        settingsFile,
        addDirs,
        ...(writableDirs.length > 0 ? { writableDirs } : {}),
        model: context.model ?? undefined, effort: context.effort ?? undefined,
        permissionMode: context.permissionMode,
        readOnly
      };
      cmd = resumeSessionId
        ? adapter.buildResumeCommand({ ...input, sessionId: resumeSessionId })
        : adapter.buildCommand(input);
      const env = accountEnv(membership, {
        ...this.taskEnv(taskId),
        ...mcpBridge?.env,
        ...(guardConfigFile ? { QUIVER_SHELL_GUARD_CONFIG: guardConfigFile } : {})
      });
      const command = membership && cmd.command === adapter.binary ? membership.binary : cmd.command;
      spawnedAt = Date.now();
      child = spawnProcess(command, cmd.args, { cwd: cmd.cwd, env });
    } catch (err: unknown) {
      const error = toError(err);
      await failRun(error);
      throw error;
    }
    const log = writer;

    // Keep the error listener installed across the spawn handshake.
    let spawnError: Error | null = null;
    let ready = false;
    const spawned = new Promise<boolean>((resolve) => {
      child.on("error", (err: Error) => {
        spawnError = err;
        if (!ready) {
          resolve(false);
        } else {
          void (async () => {
            if (settled) return;
            if (this.activeByTask.get(taskId)?.stopMode === "pause_inbox") return;
            await failRun(err);
            this.setTaskStatus(taskId, "failed");
            if (request.isInitial) await this.rollbackWorktree(taskId, context);
          })().catch((rollbackError: unknown) => {
            console.error("[acp-daemon] run rollback failed:", rollbackError);
          });
        }
      });
      child.once("spawn", () => resolve(true));
    });

    // Node can return a live PID before emitting `spawn`. Persist it while the approval is still pending.
    if (request.quotaClaim && child.pid) {
      try {
        repo.updateTaskRunPid(tempRun.id, child.pid);
      } catch (err: unknown) {
        await abortSpawned(child.pid, err);
        throw err;
      }
    }
    const didSpawn = await spawned;
    if (!didSpawn || spawnError || !child.pid) {
      const error = spawnError ?? new Error(`Failed to spawn adapter binary: ${cmd.command}`);
      if (child.pid) await abortSpawned(child.pid, error);
      else await failRun(error);
      throw error;
    }

    let committed;
    try {
      committed = repo.runInTransaction(() => {
        const claim = request.quotaClaim;
        if (claim) {
          if (this.stopRequested.has(taskId)) throw stoppedError(taskId);
          this.assertQuotaClaim(taskId, claim);
        }
        repo.updateTaskRunPid(tempRun.id, child.pid!);
        if (request.quotaHandoff) repo.setTaskRunHandoff(tempRun.id, request.quotaHandoff.from.id);
        if (modelChoice) {
          const { state, pick } = modelChoice;
          const next = activated(state, pick);
          if (next !== state) {
            const current = repo.models.readTask(taskId);
            // Edits made while preparing this run apply to the following run.
            const applied = current.revision === state.revision ? next : {
              ...next, nextSelection: current.nextSelection, revision: current.revision + 1
            };
            if (!repo.models.saveTask(taskId, applied, current.revision)) throw inboxConflict();
          }
        }
        const item = claim ? repo.resolveInboxItem(claim.inboxId, "approved", claim.note)! : undefined;
        if (claim) repo.models.setContinuation(taskId, null);
        repo.setMergeQueuedAt(taskId, null);
        repo.setTaskDenied(taskId, null);
        if (request.isInitial) repo.models.setQueuedStart(taskId, null);
        const comment = context.diffCommentId ? repo.setDiffCommentRun(context.diffCommentId, tempRun.id) : undefined;
        if (context.permissionDowngraded) repo.setTaskPermissionMode(taskId, "auto_edit");
        const task = repo.updateTaskStatus(taskId, "running")!;
        const started = repo.appendEvent({ taskId, runId: tempRun.id, type: "run.started", logOffset: 0,
          payload: { provider: adapter.id, pid: child.pid, branchName, tier: context.tier, skipVerification: context.skipVerification,
            ...(context.followUpPermissionMode && { followUpPermissionMode: context.followUpPermissionMode }) } });
        return { item, comment, task, started };
      });
    } catch (err: unknown) {
      // A process without its committed launch is never allowed to continue using this checkout.
      await abortSpawned(child.pid, err);
      throw err;
    }
    ready = true;
    const run: TaskRun = { ...tempRun, pid: child.pid, handoffFromRunId: request.quotaHandoff?.from.id ?? tempRun.handoffFromRunId };
    const active: ActiveRun = {
      runId: run.id,
      deniedTargets: new Set(),
      toolTargets: new Map(),
      writesOutside,
      pid: child.pid,
      stopMode: "none",
      closedPromise,
      externalSessionId: null,
      lastLogOffset: null,
      recentLines: [],
      recentErrorLines: [],
      context
    };
    this.activeByTask.set(taskId, active);

    if (committed.comment) this.broadcast({ kind: "diff.comment.updated", comment: committed.comment });
    this.broadcast({ kind: "task.updated", task: committed.task });
    if (context.permissionDowngraded) {
      this.warnOnce(taskId, "Switched to Auto-edit because Claude Full auto runs without a filesystem sandbox.");
    }
    this.broadcast({ kind: "event", event: committed.started });
    if (committed.item) this.publishInboxResolved(committed.item);
    if (request.quotaHandoff) this.publishQuotaHandoff(request.quotaHandoff.from, run, request.quotaHandoff.reason);
    if (request.routing) this.emitEvent(taskId, run.id, "routing.selected", request.routing);
    for (const { name } of request.addedSkills ?? []) this.emitEvent(taskId, run.id, "skill.selected", { name });
    if (catalog?.warning) this.warnOnce(taskId, catalog.warning);
    if (request.contextSummary) this.emitEvent(taskId, run.id, "context.compiled", request.contextSummary);

    // Fixed for the run, so read once.
    const runSkills = this.deps.skills ? this.deps.repo.skills.listRunSkills(run.id) : [];
    const wireStream = (stream: "stdout" | "stderr", readable: NodeJS.ReadableStream | null) => {
      if (!readable) return;
      const rl = readline.createInterface({ input: readable });
      rl.on("line", (line) => {
        if (settled) return;
        const { offset } = log.append({ ts: new Date().toISOString(), stream, line });
        active.lastLogOffset = offset;
        this.broadcast({ kind: "run.chunk", taskId, runId: run.id, stream, line, offset });
        const parsed = normalizeToolEvent(adapter.parseLine(line, stream));
        if (context.profile === "report") {
          active.reportAnswer = reportAnswer(parsed) ?? active.reportAnswer;
        }
        if (parsed.type === "run.tool" || parsed.denied?.length) {
          active.lastToolTarget = toolTarget(parsed.data) ?? active.lastToolTarget;
        }
        if (parsed.denied?.length) this.recordDenials(active, parsed.denied, offset);
        if (adapter.id === "claude-code") trackClaudeTools(active, parsed.data);
        if (parsed.externalSessionId && !active.externalSessionId) {
          active.externalSessionId = parsed.externalSessionId;
          if (!membership || !profileHomeOf(membership) ||
              (launchIdentity && this.deps.providerPool!.quotaIdentity(membership.id) === launchIdentity)) {
            this.deps.repo.updateTaskRunSession(run.id, parsed.externalSessionId);
          }
        }
        // Usage and limits are optional: reading them never changes how a run ends.
        try {
          const reported = adapter.readUsage?.(parsed.data);
          // One transaction: a baseline that moves without its usage row loses those tokens for good.
          if (reported) repo.runInTransaction(() => {
            const sessionId = active.externalSessionId ?? resumeSessionId;
            // No id at all means a fresh session, so its total is this run's own.
            const usage = adapter.usageIsSessionTotal && sessionId
              ? repo.insights.sessionUsage(adapter.id, sessionId, reported, Boolean(resumeSessionId))
              : reported;
            if (usage) repo.insights.addRunUsage(run.id, usage);
          });
        } catch (err: unknown) {
          console.error("[acp-daemon] usage could not be read:", err);
        }
        quota?.line(parsed.data);
        pushBounded(active.recentLines, line, MAX_RECENT_LINES);
        if (parsed.type === "run.error") {
          if (parsed.data.event === "result" || parsed.data.type === "result") active.resultError = parsed.summary;
          pushBounded(active.recentErrorLines, parsed.summary, MAX_RECENT_ERROR_LINES);
        } else if (stream === "stderr") {
          pushBounded(active.recentErrorLines, line, MAX_RECENT_ERROR_LINES);
        }
        if (parsed.highSignal) this.emitEvent(taskId, run.id, parsed.type, { summary: parsed.summary, stream }, offset);
        for (const name of skillsReadByEvent(parsed, runSkills)) {
          recordSkillUse({ repo: this.deps.repo, onBroadcast: (msg) => this.broadcast(msg) }, run.id, name);
        }
        if (active.stopMode === "none") this.checkEvent(active, parsed);
      });
    };

    wireStream("stdout", child.stdout);
    wireStream("stderr", child.stderr);

    // On "exit", not "close": a helper that inherited the output keeps "close" from ever coming.
    child.once("exit", () => {
      this.leftovers.set(taskId, killLeftovers(child.pid ?? 0, spawnedAt)
        .catch((err: unknown) => console.error("[acp-daemon] leftover cleanup failed:", err)));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      try {
        log.close();
      } catch {
        // Ignore double close
      }
      const finish = () => {
        try {
          this.handleClose(active, code, launchIdentity, () => {
            try {
              releaseSlot();
            } finally {
              this.activeByTask.delete(taskId);
            }
          });
        } finally {
          resolveClosed();
        }
      };
      active.exited = true;
      removeSettingsFile();
      const saves = this.deps.checkpoints && context.profile !== "cross_review";
      // Codex writes its limits to a file only; they are read before the next account is picked.
      const limitsOf = adapter.id === "codex-cli" && active.externalSessionId ? quota : null;
      if (!saves && !limitsOf) return finish();
      // The task stays active until the files are saved, so stop, steer, discard and shutdown wait for it.
      void (async () => {
        if (limitsOf) await limitsOf.close(active.externalSessionId);
        if (saves) await this.saveCheckpoint(active);
        finish();
      })().catch((err: unknown) => console.error("[acp-daemon] run end failed:", err));
    });

    return run;
  }

  /** Never rejects: a restore point that cannot be saved must not change how the run ends. */
  private async saveCheckpoint({ context, runId, lastLogOffset }: ActiveRun): Promise<void> {
    const { taskId, workspace } = context;
    try {
      // A helper the agent left behind may still be writing.
      await this.leftovers.get(taskId);
      await this.deps.checkpoints!.capture({
        task: this.deps.repo.getTask(taskId)!,
        workspace,
        // Also the current file, so that a path denied during the run is already left out.
        configs: [context.acpConfig, this.startConfig(workspace.id, taskId), loadAcpConfig(workspace.rootPath)],
        runId,
        eventId: this.deps.repo.listEventsByTask(taskId).at(-1)?.id ?? null,
        logOffset: lastLogOffset,
        label: `After run ${this.deps.repo.listTaskRuns(taskId).length}`
      });
    } catch (err: unknown) {
      const reason = scrubSecretsAndPii(toError(err).message).text.slice(0, 1000);
      this.emitEvent(taskId, runId, "task.warning", { summary: `A restore point could not be saved for this run. ${reason}` });
    }
  }

  private handleClose(active: ActiveRun, code: number | null, launchIdentity: string | null, releaseSlot: () => void): void {
    const { runId, context } = active;
    const { taskId, membership } = context;

    const stopped = () => {
      const { stopMode } = active;
      if (stopMode === "none") return false;
      this.deps.repo.finishTaskRun(runId, "stopped", code);
      this.emitEvent(taskId, runId, "run.stopped", { exitCode: code, by: stopMode });
      if (stopMode === "user") this.setTaskStatus(taskId, "failed");
      return true;
    };

    if (active.stopMode !== "none" || (code === 0 && !active.resultError)) {
      releaseSlot();
      if (stopped()) return;
      this.deps.repo.finishTaskRun(runId, "completed", code, { summary: active.reportAnswer });
      this.emitEvent(taskId, runId, "run.exited", { exitCode: code });
      this.markCommentAddressed(context.diffCommentId ?? this.deps.repo.findDiffCommentByRunId(runId)?.id);
      if (this.deps.verificationGate) {
        void this.withTransition(taskId, () => this.verifyCompletedRun(active)).catch((err: unknown) => {
          console.error("[acp-daemon] verification failed:", err);
          this.setTaskStatus(taskId, "failed");
        });
      } else {
        this.setTaskStatus(taskId, "done");
      }
      return;
    }

    const { providerPool: pool, repo } = this.deps;
    let failure: { errorClass: TaskRun["errorClass"]; summary: string } | undefined;
    let accountLimited = false;
    let limitedModel: string | undefined;
    const launchedPinned = context.modelChoice?.pick.kind === "ready";
    try {
      if (pool && membership) {
        const rules = this.deps.getErrorRules?.() ?? pool.getErrorRules();
        const classified = context.adapter.classifyError(active.recentErrorLines.join("\n"), rules);
        const state = repo.models.readTask(taskId);
        const manual = launchedPinned || (state.nextSelection ?? state.selection).mode === "pinned";
        const sameAccount = launchIdentity !== null && pool.quotaIdentity(membership.id) === launchIdentity;
        const textLimit = classified.errorClass === "rate_limit" && !classified.modelScoped;
        const structuredLimit = manual && sameAccount && classified.errorClass === "unknown" && !classified.modelScoped &&
          pool.quotaSignalsFor(membership.id).some((signal) => signal.source === "cli" && signal.status === "exhausted");
        const summary = scrubSecretsAndPii(classified.summary).text;
        failure = structuredLimit ? { errorClass: "rate_limit", summary: summary || "The account reached its limit." }
          : { errorClass: classified.errorClass, summary };
        // A model-scoped limit still stops the pinned model, so its backup takes over; only the cooldown is skipped.
        accountLimited = sameAccount && (textLimit || structuredLimit || (launchedPinned && classified.errorClass === "rate_limit"));
        if (classified.modelScoped && context.modelChoice?.pick.kind === "ready") limitedModel = context.modelChoice.pick.target.model;
        // A changed Codex binding must not inherit limits from its predecessor.
        if (sameAccount && textLimit) {
          pool.markCooldown(membership.id, classified.retryAfterSec, failure.summary);
        }
      }
      if (!failure && active.resultError) {
        failure = { errorClass: "unknown", summary: scrubSecretsAndPii(active.resultError).text };
      }
    } finally {
      // Cooldown and final quota observations arrive before freeing the slot for queued work.
      releaseSlot();
    }

    if (stopped()) return;
    repo.finishTaskRun(runId, "failed", code, failure);
    this.emitEvent(taskId, runId, "run.exited", { exitCode: code });
    if (pool && membership && failure?.errorClass === "rate_limit") {
      const state = repo.models.readTask(taskId);
      const choice = state.nextSelection ?? state.selection;
      if (choice.mode === "pinned" && accountLimited) {
        void this.withTransition(taskId, () => this.handoffAtQuota(active, state, membership.id, limitedModel)).catch((err: unknown) => {
          console.error("[acp-daemon] quota handoff failed:", err);
        });
        return;
      }
      const accountExhausted = accountLimited
        ? pool.exhaustedAccounts(membership.id)
        : undefined;
      const exhausted = launchedPinned && accountExhausted && state.nextSelection?.mode === "auto"
        ? accountExhausted
        : undefined;
      if (choice.mode === "auto" && context.attemptHandoffs < (this.deps.getMaxHandoffs?.() ?? pool.getMaxHandoffs())) {
        const excludeIds = accountExhausted ? new Set([...context.triedMemberships, ...accountExhausted]) : context.triedMemberships;
        const next = pool.selectMembership({ excludeIds, ...this.accountOptions(context.tier) });
        if (next) {
          pool.acquireSlot(next.id);
          void this.withTransition(taskId, () => this.handoff(active, next, state, exhausted, accountExhausted)).catch((err: unknown) => {
            console.error("[acp-daemon] clean handoff failed:", err);
          });
          return;
        }
      }
      if (exhausted) {
        this.pauseAfterQuota(active);
        return;
      }
    }
    this.setTaskStatus(taskId, "failed");
  }

  private async handoffAtQuota(from: ActiveRun, state: SelectionState, accountId: string, limitedModel?: string): Promise<void> {
    await null;
    const { repo, providerPool: pool } = this.deps;
    const { taskId } = from.context;
    const previous = repo.getTaskRun(from.runId)!;
    if (this.stopRequested.has(taskId)) {
      this.setTaskStatus(taskId, "failed");
      return;
    }
    const pick = this.workerAfterQuota(state, accountId, limitedModel);
    let slotOwnedHere = false;
    try {
      if (pick) {
        const reservation = this.reserveWorker(pick.membership);
        slotOwnedHere = true;
        const fallback = this.claudeFallbackMode(from.context.adapter.id, pick.membership.adapter, from.context.permissionMode);
        const context = this.withWorkerModel({
          ...from.context,
          ...fallback,
          membership: pick.membership,
          adapter: this.resolveAdapter(pick.membership.adapter),
          skills: await this.quotaSkills(from.context)
        }, state, pick);
        const prompt = await this.handoffPrompt(context, from.recentLines, "The previous account reached its limit");
        slotOwnedHere = false;
        await this.launchRun(context, {
          ...prompt, reservation, quotaHandoff: { from: previous, reason: "rate_limit" }
        });
        if (this.stopRequested.has(taskId)) await this.killActive(taskId);
        return;
      }
    } catch (err) {
      if (slotOwnedHere) pool!.releaseSlot(pick!.membership.id);
      if (!this.stopRequested.has(taskId)) this.warnOnce(taskId, "The selected account could not continue the task.");
    }

    if (this.stopRequested.has(taskId)) {
      this.setTaskStatus(taskId, "failed");
      return;
    }
    this.pauseAfterQuota(from);
  }

  private pauseAfterQuota(from: ActiveRun): void {
    const { repo } = this.deps;
    const { taskId } = from.context;
    const result = repo.runInTransaction(() => this.storeQuotaPause(taskId, {
      runId: from.runId,
      checkpointId: this.deps.checkpoints?.list(taskId).at(-1)?.id ?? null,
      commentId: from.context.diffCommentId ?? repo.findDiffCommentByRunId(from.runId)?.id ?? null,
      instructions: from.context.steering
    }));
    this.publishInbox(result);
  }

  private publishQuotaHandoff(from: TaskRun, to: TaskRun, reason: "rate_limit" | "quota_resume"): void {
    this.emitEvent(from.taskId, from.id, "run.handoff", {
      summary: `Account limit: ${from.model ?? from.provider} to ${to.model ?? to.provider}`,
      fromMembershipId: from.membershipId, fromModel: from.model, fromEffort: from.effort,
      toMembershipId: to.membershipId, toModel: to.model, toEffort: to.effort, reason
    });
  }

  private approvedActions(taskId: string): Set<string> {
    return new Set(this.deps.repo.listInboxItems({ taskId, status: "approved" })
      .filter((item) => item.kind === "permission" && typeof item.payload.fingerprint === "string")
      .map((item) => item.payload.fingerprint as string));
  }

  private recordDenials(active: ActiveRun, entries: NonNullable<ParsedAdapterEvent["denied"]>, offset: number): void {
    const { taskId } = active.context;
    const { repo } = this.deps;
    for (const entry of entries) {
      const raw = entry.target.trim();
      const generic = !raw || /^(?:command|tool|bash)$/i.test(raw);
      const match = entry.toolUseId ? active.toolTargets.get(entry.toolUseId)
        : active.context.adapter.id === "claude-code" ? undefined : active.lastToolTarget;
      const resolved = (generic && match) || raw || "tool";
      // Antigravity repeats the tool refusal in its final result.
      if (active.deniedTargets.has(resolved)) continue;
      active.deniedTargets.add(resolved);
      const target = scrubSecretsAndPii(resolved).text.slice(0, 200);
      const reason = scrubSecretsAndPii(entry.reason.trim() || "Not allowed in this permission mode").text.slice(0, 200);
      repo.setTaskDenied(taskId, { target, reason, count: active.deniedTargets.size });
      this.emitEvent(taskId, active.runId, "run.denied", { summary: `${target}: ${reason}` }, offset);
      this.broadcast({ kind: "task.updated", task: repo.getTask(taskId)! });
    }
  }

  private checkEvent(active: ActiveRun, parsed: ParsedAdapterEvent): void {
    const hits = detectCriticalActions(parsed);
    const hit = active.context.permissionMode === "full_auto"
      ? hits.find((entry) => entry.kind === "secret_access")
      : hits[0];
    if (hit && !active.context.approvedActions.has(hit.fingerprint)) {
      const externalContent = active.context.followUpPermissionMode !== undefined ||
        Boolean(active.context.diffCommentId && this.deps.repo.getDiffComment(active.context.diffCommentId)?.externalId);
      this.pauseRun(active, { kind: "permission", title: `Permission required: ${hit.kind}`,
        detail: hit.detail, fingerprint: hit.fingerprint }, {
        fingerprint: hit.fingerprint, kind: hit.kind,
        ...(hit.commandHashes?.length ? { commandHashes: hit.commandHashes } : {}),
        ...(externalContent ? { externalComment: true } : {})
      });
      return;
    }
    const trip = active.context.circuitBreaker?.recordEvent(parsed);
    if (trip?.tripped) {
      this.pauseRun(active, { kind: "doom_loop", title: "Circuit breaker tripped",
        detail: `${trip.reason}: ${parsed.summary}\n${JSON.stringify(parsed.data)}`, fingerprint: trip.fingerprint },
      { fingerprint: trip.fingerprint, reason: trip.reason });
    }
  }

  private pauseRun(active: ActiveRun, reason: NonNullable<RunContext["pauseReason"]>, payload: Record<string, unknown>): void {
    active.stopMode = "pause_inbox";
    active.context = { ...active.context, pauseReason: reason };
    this.pausedByTask.set(active.context.taskId, active);
    this.openInbox(active.context.taskId, active.runId, reason.kind, reason.title, reason.detail, payload);
    active.pauseKill = killProcessTree(active.pid, 600).catch((err: unknown) => {
      if (this.activeByTask.get(active.context.taskId) === active) {
        this.emitEvent(active.context.taskId, active.runId, "run.error", { summary: `Unable to stop paused process: ${toError(err).message}` });
      }
    });
  }

  openInbox(taskId: string, runId: string | null, kind: InboxItem["kind"], title: string, detail: string, payload: Record<string, unknown>): InboxItem {
    const scrubbed = scrubSecretsAndPii(detail).text;
    const bounded = scrubbed.length > 4000
      ? `${scrubbed.slice(0, 2400)}\n… (${scrubbed.length - 3900} characters omitted) …\n${scrubbed.slice(-1500)}`
      : scrubbed;
    const result = this.deps.repo.runInTransaction(() => {
      // A task that waits for a decision does not stay in the merge queue.
      this.deps.repo.setMergeQueuedAt(taskId, null);
      return {
        item: this.deps.repo.createInboxItem({ taskId, runId, kind, title, detail: bounded, payload }),
        task: this.deps.repo.updateTaskStatus(taskId, "needs_approval")!
      };
    });
    this.publishInbox(result);
    return result.item;
  }

  /** Called inside the same transaction that parks the task and its continuation. */
  private storeQuotaPause(taskId: string, continuation: Omit<TaskContinuation, "pauseId">): { item: InboxItem; task: Task } {
    const { repo } = this.deps;
    const pending = repo.models.continuation(taskId);
    const existing = pending && repo.getInboxItem(pending.pauseId);
    if (existing?.status === "pending") return { item: existing, task: repo.getTask(taskId)! };
    const item = repo.createInboxItem({
      taskId, runId: continuation.runId, kind: "quota_reached", title: "Account limit reached",
      detail: "Choose an available account, model and effort to continue this task.",
      payload: { checkpointId: continuation.checkpointId, commentId: continuation.commentId }
    });
    repo.models.setContinuation(taskId, { ...continuation, pauseId: item.id });
    repo.setMergeQueuedAt(taskId, null);
    return { item, task: repo.updateTaskStatus(taskId, "needs_approval")! };
  }

  private publishInbox({ item, task }: { item: InboxItem; task: Task }): void {
    const { taskId, runId, kind, payload } = item;
    if (kind === "doom_loop") this.emitEvent(taskId, runId, "circuit.tripped", { ...payload, summary: item.detail });
    this.emitEvent(taskId, runId, "inbox.created", { inboxId: item.id, kind, summary: item.detail });
    this.broadcast({ kind: "task.updated", task });
    this.broadcast({ kind: "inbox.updated", item });
    this.notifySettled(task);
  }

  private publishInboxResolved(item: InboxItem): void {
    this.emitEvent(item.taskId, item.runId, "inbox.resolved", { inboxId: item.id, decision: item.status, kind: item.kind });
    this.broadcast({ kind: "inbox.updated", item });
  }

  private assertQuotaClaim(taskId: string, claim: QuotaClaim): TaskContinuation {
    const { repo } = this.deps;
    const continuation = repo.models.continuation(taskId);
    const item = repo.getInboxItem(claim.inboxId);
    if (continuation?.pauseId !== claim.inboxId || item?.status !== "pending" || item.kind !== "quota_reached" ||
        repo.getTask(taskId)?.status !== "needs_approval" || repo.models.readTask(taskId).revision !== claim.revision) {
      throw inboxConflict();
    }
    return continuation;
  }

  private assertNoUncertainRun(taskId: string): void {
    if (this.deps.repo.listTaskRuns(taskId).some((run) => run.status === "running" ||
        (run.status === "reconciled" && run.pid !== null && isProcessAlive(run.pid)))) {
      throw conflict("An earlier run may still be active. Verify that it has ended before continuing the task.");
    }
  }

  private async resolveQuotaInbox(item: InboxItem, selection: ModelSelection, note?: string): Promise<{ item: InboxItem; task: Task }> {
    const { repo } = this.deps;
    const { taskId } = item;
    if (this.transitioning.has(taskId) || this.activeByTask.has(taskId)) throw inboxConflict();
    const stored = repo.models.readTask(taskId);
    const claim = { inboxId: item.id, revision: stored.revision, note };
    const continuation = this.assertQuotaClaim(taskId, claim);
    this.assertNoUncertainRun(taskId);
    if (selection.mode === "pinned") this.deps.providerPool?.validateSelection(selection);
    const state = { ...stored, nextSelection: selection };
    const task = repo.getTask(taskId)!;
    const workspace = repo.getTaskWorkspace(task);
    if (!workspace) throw conflict("The task's project is unavailable.");

    // The transition claims the pause before the first await. The durable card remains pending until spawn.
    return this.withTransition(taskId, async () => {
      try {
        if (continuation.runId === null) {
          const start = repo.models.queuedStart(taskId);
          await this.startRun(workspace, task.prompt, {
            ...start, taskId, profile: task.profile, permissionMode: task.permissionMode ?? "auto_edit"
          }, false, { state, claim });
        } else {
          await this.continueInboxRun(item, { state, claim, continuation });
        }
      } catch (err) {
        if ((err as { code?: string }).code === "CONFLICT") throw err;
        throw conflict("The task could not start with that choice. Check the account and project, then try again.");
      }
      return { item: repo.getInboxItem(item.id)!, task: repo.getTask(taskId)! };
    });
  }

  async resolveInboxItem(
    inboxId: string, decision: ResolveInboxInput["decision"], note?: string, selection?: ModelSelection, switchToFullAuto?: boolean
  ): Promise<{ item: InboxItem; task: Task }> {
    const repo = this.deps.repo;
    const initial = repo.getInboxItem(inboxId);
    if (!initial) throw new Error(`Inbox item ${inboxId} not found`);
    if (initial.status !== "pending") throw inboxConflict();
    if (switchToFullAuto === true && (initial.kind !== "permission" || decision !== "approved")) {
      throw Object.assign(new Error("Switching to Full auto is only available when approving a permission request."), { code: "BAD_REQUEST" });
    }
    if (switchToFullAuto === true) {
      const externalComment = initial.runId && repo.findDiffCommentByRunId(initial.runId)?.externalId;
      if (externalComment || initial.payload.externalComment === true) {
        const source = externalComment ? "an imported review comment" : "a GitHub check";
        throw Object.assign(new Error(`Switching to Full auto is not available while fixing ${source}.`), { code: "BAD_REQUEST" });
      }
    }
    if (initial.kind === "quota_reached") {
      if (decision !== "approved" || !selection) {
        throw Object.assign(new Error("Choose a model to continue this task."), { code: "BAD_REQUEST" });
      }
      return this.resolveQuotaInbox(initial, selection, note);
    }
    if (repo.models.continuation(initial.taskId)) {
      throw conflict("Choose a model from the task's quota approval.");
    }
    const taskId = initial.taskId;
    // The user fixed the cause in their own checkout; no agent may be started for that.
    const backToMerge = initial.kind === "verification_failed" || (initial.kind === "merge_conflict" && initial.payload.retry === true);
    let emptyDiff = false;
    if (decision === "approved" && initial.kind === "verification_failed") {
      // The worktree may have changed while waiting. A diff that cannot be read counts as a change.
      const task = repo.getTask(taskId)!;
      const workspace = repo.getTaskWorkspace(task)!;
      emptyDiff = !task.worktreePath ||
        await this.deps.worktreeManager.getDiff(task.worktreePath, taskDiffBase(task, workspace.mainBranch)).then((diff) => !diff, () => false);
    }
    if (decision === "approved" && !backToMerge) {
      // Keep the item pending if the paused process cannot be stopped or no
      // membership is available yet. A later resolve request can safely retry.
      await this.waitForPausedRun(taskId);
      if (repo.getInboxItem(inboxId)?.status !== "pending") throw inboxConflict();
      const task = repo.getTask(taskId)!;
      if (this.transitioning.has(taskId) || this.activeByTask.has(taskId)) throw new Error(`Task ${taskId} is busy`);
      if (!task.worktreePath || !fs.existsSync(task.worktreePath)) throw new Error("Task worktree directory does not exist");
      const pick = this.readyWorker(repo.models.readTask(taskId));
      if (pick.kind === "auto" && this.deps.providerPool && !this.deps.providerPool.selectMembership()) {
        throw new Error("No eligible provider membership is available");
      }
    }
    const { item, updatedTask } = repo.runInTransaction(() => {
      if (repo.getInboxItem(inboxId)?.status !== "pending" || repo.models.continuation(taskId)) throw inboxConflict();
      const item = repo.resolveInboxItem(inboxId, decision, note)!;
      const updatedTask = switchToFullAuto === true ? repo.setTaskPermissionMode(taskId, "full_auto") : null;
      return { item, updatedTask };
    });
    if (updatedTask) this.broadcast({ kind: "task.updated", task: updatedTask });
    this.publishInboxResolved(item);

    if (decision !== "approved") {
      this.pausedByTask.delete(taskId);
      const task = repo.getTask(taskId)!;
      if (task.status !== "done" && task.status !== "ready_to_merge") this.setTaskStatus(taskId, "failed");
    } else if (backToMerge) {
      // Accepting a run that changed nothing closes it: there is nothing to merge.
      // Nothing will merge it, so its ports are freed here.
      if (emptyDiff) repo.setTaskPortBase(taskId, null);
      this.setTaskStatus(taskId, emptyDiff ? "done" : "ready_to_merge");
    } else {
      await this.withTransition(taskId, () => this.continueInboxRun(item)).catch((err: unknown) => {
        this.setTaskStatus(taskId, "failed");
        throw err;
      });
    }
    return { item, task: repo.getTask(taskId)! };
  }

  private async waitForPausedRun(taskId: string): Promise<void> {
    await this.transitions.get(taskId);
    const paused = this.pausedByTask.get(taskId);
    if (paused && this.activeByTask.get(taskId) === paused) {
      await paused.pauseKill;
      if (this.activeByTask.get(taskId) === paused) await this.killRun(paused);
      await paused.closedPromise;
    }
  }

  private async continueInboxRun(
    item: InboxItem, quota?: { state: SelectionState; claim: QuotaClaim; continuation: TaskContinuation }
  ): Promise<void> {
    const { taskId } = item;
    const paused = this.pausedByTask.get(taskId);
    this.pausedByTask.delete(taskId);
    const task = this.deps.repo.getTask(taskId)!;
    const previous = item.runId ? this.deps.repo.getTaskRun(item.runId) ?? undefined : undefined;
    if (quota && (!previous || previous.id !== quota.continuation.runId || previous.taskId !== taskId)) {
      throw conflict("The interrupted run is unavailable.");
    }
    const workspace = this.deps.repo.getTaskWorkspace(task);
    if (!workspace || !task.worktreePath || !fs.existsSync(task.worktreePath)) throw new Error("Task worktree directory does not exist");
    if (this.activeByTask.has(taskId)) throw new Error(`Task ${taskId} is busy`);
    const pool = this.deps.providerPool;
    const routed = previous ? this.deps.repo.insights.runRouting(previous.id) : null;
    const state = quota?.state ?? this.deps.repo.models.readTask(taskId);
    const started = this.deps.repo.listEventsByTask(taskId).find((event) => event.runId === previous?.id && event.type === "run.started");
    const comment = quota?.continuation.commentId ? this.deps.repo.getDiffComment(quota.continuation.commentId) :
      previous ? this.deps.repo.findDiffCommentByRunId(previous.id) : null;
    const followUpPermissionMode = item.kind === "merge_conflict" ? undefined
      : PermissionModeSchema.safeParse(started?.payload.followUpPermissionMode).data;
    const followUpComment = item.kind === "merge_conflict" ? null : comment;
    const profile = followUpPermissionMode || followUpComment ? "quick_fix" : task.profile;
    let savedPrompt: string | undefined;
    if (!paused && previous && (followUpPermissionMode || followUpComment)) {
      try {
        savedPrompt = fs.readFileSync(previous.logPath + FOLLOW_UP_PROMPT_SUFFIX, "utf8");
      } catch (err: unknown) {
        // Older runs may not have saved a prompt.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    if (followUpPermissionMode && !paused && savedPrompt === undefined) {
      throw conflict("The check fix prompt is unavailable. Start the check fix again.");
    }
    const rawPrompt = (item.kind === "merge_conflict" ? undefined : paused?.context.rawPrompt) ?? savedPrompt ??
      (followUpComment ? buildDiffCommentPrompt(followUpComment, task.prompt) : task.prompt);
    const autoRouting = previous?.selection?.mode === "pinned" && (state.nextSelection ?? state.selection).mode === "auto"
      ? await this.scoreTask(workspace, rawPrompt, profile) : null;
    const pick = this.readyWorker(state);
    const membership = pick.kind === "ready" ? pick.membership
      : pool?.selectMembership({ quotaContinuation: Boolean(quota), preferredId: previous?.membershipId ?? undefined, ...this.accountOptions(autoRouting?.tier ?? routed?.tier) }) ?? null;
    if (pool && !membership) throw new Error("No eligible provider membership is available");
    const adapter = this.resolveAdapter(membership?.adapter ?? previous?.provider ?? DEFAULT_ADAPTER_ID);
    const acpConfig = loadAcpConfig(workspace.rootPath);
    const storedTier = started?.payload.tier;
    let context: RunContext = {
      taskId, profile, workspace, worktreePath: task.worktreePath,
      branchName: task.branchName ?? "", attemptHandoffs: 0,
      triedMemberships: new Set(membership ? [membership.id] : []), steering: quota?.continuation.instructions ?? [],
      diffCommentId: comment?.id ?? null,
      tier: storedTier === "fast" || storedTier === "frontier" ? storedTier : "balanced",
      skipVerification: started?.payload.skipVerification === true,
      model: previous?.model ?? null, effort: previous?.effort ?? null, score: routed?.score ?? null, skills: [],
      ...paused?.context,
      rawPrompt,
      followUpPermissionMode,
      ...(() => {
        const base = followUpPermissionMode ?? (comment?.externalId && item.kind !== "merge_conflict" ? "auto_edit" : (task.permissionMode ?? "auto_edit"));
        return previous && previous.provider !== adapter.id
          ? this.claudeFallbackMode(previous.provider, adapter.id, base)
          : { permissionMode: base, permissionDowngraded: false };
      })(),
      adapter, membership, acpConfig,
      deniedAbsPaths: this.bootstrapManager.collectDeniedAbsPaths(workspace.rootPath, task.worktreePath, acpConfig),
      approvedActions: this.approvedActions(taskId), circuitBreaker: null, pauseReason: undefined
    };
    if (pick.kind === "auto" && previous?.selection?.mode === "pinned") {
      const auto = autoRouting?.route(adapter.id);
      context = { ...context, model: auto?.model ?? null, effort: auto?.effort ?? null, tier: auto?.tier ?? "balanced", score: auto?.score ?? null };
    } else if (pick.kind === "auto" && previous?.provider !== adapter.id) {
      context = { ...context, model: this.deps.routingConfigLoader?.getConfig().tierModels[adapter.id]?.[context.tier] ?? null };
    }
    context = this.withWorkerModel(context, state, pick);
    const reservation = this.reserveWorker(membership);
    // A fix based on GitHub content keeps to what was approved during it.
    if (followUpPermissionMode || (context.diffCommentId && this.deps.repo.getDiffComment(context.diffCommentId)?.externalId)) {
      const approved = item.kind === "permission" ? [item.payload.fingerprint as string] : [];
      context.approvedActions = new Set([...paused?.context.approvedActions ?? [], ...approved]);
    }
    let slotOwnedHere = membership !== null;
    try {
      if (item.kind === "merge_conflict") {
        try {
          const base = await taskUpdateBase(task, workspace, this.deps.worktreeManager);
          await this.deps.worktreeManager.startConflictMerge(task.worktreePath, base);
        } catch (err) {
          // Uncommitted work blocks the merge, e.g. after a failed commit hook. The agent fixes that first.
          console.error("[acp-daemon] conflict merge did not start:", err);
        }
      }
      const continuation = await this.prepareInboxContinuation(context, item, previous, paused?.recentLines ?? []);
      if (this.stopRequested.has(taskId)) throw stoppedError(taskId);
      slotOwnedHere = false;
      await this.launchRun(continuation.context, {
        ...continuation.request, reservation,
        ...(quota && previous && {
          quotaClaim: quota.claim,
          quotaHandoff: { from: previous, reason: "quota_resume" }
        })
      });
      if (this.stopRequested.has(taskId)) await this.killActive(taskId);
    } catch (err) {
      if (slotOwnedHere) pool!.releaseSlot(membership!.id);
      throw err;
    }
  }

  private async prepareInboxContinuation(
    context: RunContext,
    item: InboxItem,
    previous: TaskRun | undefined,
    recentLines: string[]
  ): Promise<{ context: RunContext; request: LaunchRequest }> {
    const { adapter, acpConfig } = context;
    if (item.kind === "quota_reached") {
      context = { ...context, skills: await this.quotaSkills(context) };
      return { context, request: await this.handoffPrompt(context, [], "The previous account reached its limit") };
    }
    context = await this.withTaskSkills(context);
    let resumeSessionId: string | null = null;
    let prompt: Pick<LaunchRequest, "promptText" | "catalog">;
    let contextSummary: ContextSummary | undefined;
    if (item.kind === "permission") {
      resumeSessionId = this.resumeSession(context, previous);
      const reason = `User approved the requested action: ${item.detail}`;
      prompt = resumeSessionId
        ? { promptText: `${reason}\nContinue the original task.`, catalog: await this.resumedCatalog(context, previous?.id) }
        : await this.handoffPrompt(context, recentLines, reason);
    } else if (item.kind === "merge_conflict") {
      // Resolving a conflict edits files and is not the previous run's comment fix.
      context = { ...context, profile: "quick_fix", diffCommentId: null, approvedActions: this.approvedActions(context.taskId) };
      prompt = await this.handoffPrompt(context, recentLines, `The branch could not be merged into ${context.workspace.mainBranch}. ` +
        `Fix the cause; where the worktree has conflict markers, resolve them keeping the intent of both sides. ` +
        `Listed files without conflict markers (binary files, or modified on one side and deleted on the other) also need an explicit decision: ` +
        `keep, replace or delete each one.\n${item.detail}`);
    } else {
      const escalation = classifyEscalation(item.detail);
      if (escalation === "logic_error" && context.modelChoice?.pick.kind !== "ready") {
        const tiers: ModelTier[] = ["fast", "balanced", "frontier"];
        const tier = tiers[Math.min(tiers.indexOf(context.tier) + 1, tiers.length - 1)]!;
        const effort = EFFORT_ORDER[Math.min(EFFORT_ORDER.indexOf(context.effort ?? "medium") + 1, EFFORT_ORDER.length - 1)]!;
        context = { ...context, tier, effort, model: this.deps.routingConfigLoader?.getConfig().tierModels[adapter.id]?.[tier] ?? null };
      }
      const comment = context.diffCommentId ? this.deps.repo.getDiffComment(context.diffCommentId) : null;
      const { prompt: background } = this.deps.repo.getTask(context.taskId)!;
      const compiled = escalation === "context_error"
        // Only the first few words are searched for: the reviewer's and the file's name, not the headings around them.
        ? await compileContext({ repoPath: context.worktreePath, prompt: comment ? `${comment.body}\n${path.posix.basename(comment.filePath)}\n${background}` : context.rawPrompt,
            tokenBudget: this.tokenBudget + 2000, denyPaths: acpConfig?.env.denyPaths })
        : null;
      const expanded = compiled ? `\n\n# Repository Context\n${compiled.compiledText}` : "";
      const reserve = Math.min(EXPANDED_CONTEXT_ROOM, promptCost(expanded));
      const rawPrompt = compiled && comment && context.rawPrompt.endsWith(background)
        ? context.rawPrompt.slice(0, context.rawPrompt.length - background.length) + fit(background, BACKGROUND_ROOM)
        : context.rawPrompt;
      const handoff = await this.handoffPrompt({ ...context, rawPrompt }, recentLines, `Circuit breaker approved: ${item.detail}`, reserve);
      prompt = handoff;
      if (compiled) {
        // Reserve space for expanded context while retaining the reason, original
        // task and current diff at the beginning of the Clean Handoff. Skills do not count: chosen ones must stay whole.
        const { promptText, catalog } = handoff;
        const chosen = selectedBlock(context.skills);
        // The last text that must stay: the chosen skills, which follow the task, or else the comment that is being fixed.
        const last = chosen || (comment ? expandAttachmentRefs(rawPrompt, this.deps.dataDir, context.workspace.id).text : "");
        const head = promptCost(promptText.slice(0, promptText.indexOf(last) + last.length));
        const limit = Math.min(8000 + head + promptCost(catalog?.block ?? ""), MAX_PROMPT_CHARS - reserve);
        // The catalog, the diff and the output make room for the context, the chosen skills do not.
        prompt = { ...handoff, promptText: clampCliPrompt(promptText, chosen ? Math.max(limit, head + CUT_MARK) : limit) + expanded };
        contextSummary = compiled.summary;
      }
    }
    return { context, request: {
      ...prompt, resumeSessionId, contextSummary,
      handoffFromRunId: item.kind === "doom_loop" || (!resumeSessionId &&
        (context.modelChoice?.pick.kind === "ready" || previous?.selection?.mode === "pinned")) ? item.runId ?? undefined : undefined
    } };
  }

  private async collectEvidence(task: Task, workspace: Workspace, runId: string | null, membershipId: string | null, skipVerification: boolean, diff: string,
    settle?: (artifact: Artifact, evidence: EvidenceBundlePayload) => void): Promise<{ artifact: Artifact; evidence: EvidenceBundlePayload }> {
    if (!this.deps.verificationGate || !task.worktreePath) throw new Error("Verification is unavailable for this task");
    const acpConfig = loadAcpConfig(workspace.rootPath);
    const approved = verificationCommandsApproved(workspace, acpConfig);
    const worktreePath = task.worktreePath;
    // What a commit of the folder would hold. Unknown is fine: publishing then runs the checks itself.
    // Excluded as for restore points, so that no copy of a denied file gets into the repository.
    const stamp = async () => {
      if (!acpConfig || !approved || skipVerification) return undefined;
      try {
        // A tree only names a submodule's commit, not what the checks saw inside it.
        if (await this.deps.worktreeManager.hasChangedSubmodules(worktreePath)) return undefined;
        return checkStamp(await worktreeTree(worktreePath, checkpointExclude(workspace.rootPath, worktreePath, [acpConfig])), acpConfig);
      } catch {
        return undefined;
      }
    };
    const before = await stamp();
    const evidence = await this.deps.verificationGate.run({
      task, workspace, worktreePath, acpConfig,
      commandsApproved: approved, diff,
      primaryMembershipId: membershipId, skipVerification, taskEnv: this.taskEnv(task.id),
      stopRequested: () => this.stopped || this.stopRequested.has(task.id)
    });
    // Files that changed while the checks ran leave it open what passed.
    if (before && evidence.checks.length > 0 && evidence.checks.every((check) => check.ok) && await stamp() === before) {
      evidence.verified = before;
    }
    // One transaction with what the result leads to, so that an interrupted daemon keeps both or neither.
    const artifact = this.deps.repo.runInTransaction(() => {
      const saved = this.persistEvidence(task.id, runId, evidence);
      settle?.(saved, evidence);
      return saved;
    });
    this.deps.playbooks?.record(task, evidence.checks);
    return { artifact, evidence };
  }

  private persistEvidence(taskId: string, runId: string | null, evidence: EvidenceBundlePayload): Artifact {
    const { provider, accountId, accountLabel, model } = this.deps.repo.getTask(taskId)!;
    if (provider) evidence.ranWith = { provider, accountId, accountLabel, model };
    const artifact = this.deps.repo.createArtifact({ taskId, runId, kind: "evidence_bundle", title: "Evidence bundle", payload: evidence });
    this.broadcast({ kind: "artifact.created", artifact });
    this.emitEvent(taskId, runId, "verification.completed", { artifactId: artifact.id, checks: evidence.checks.length,
      highFindings: evidence.audit?.findings.filter((finding) => finding.severity === "high").length ?? 0 });
    return artifact;
  }

  private async verifyCompletedRun(active: ActiveRun): Promise<void> {
    await null;
    const { context, runId } = active;
    const { taskId, worktreePath } = context;
    this.setTaskStatus(taskId, "verifying");
    let emptyDiff = false;
    try {
      const task = this.deps.repo.getTask(taskId)!;
      const workspace = this.deps.repo.getTaskWorkspace(task)!;
      const baseline = taskDiffBase(task, workspace.mainBranch);
      const diff = await this.deps.worktreeManager.getDiff(worktreePath, baseline);
      emptyDiff = !diff;
      // An answer alone can complete a report or an Ask task.
      // The folder stays: it may hold ignored files of the user's.
      if (!diff && (context.permissionMode === "ask" || (context.profile === "report" && !active.writesOutside))) {
        this.deps.repo.setTaskPortBase(taskId, null);
        this.setTaskStatus(taskId, "done");
        return;
      }
      if (context.profile === "cross_review" && !diff) {
        // The answer is the result: there is nothing to verify or merge.
        this.setTaskStatus(taskId, "done");
        await this.removeTaskWorktree(taskId, context.acpConfig);
        return;
      }
      // Edits in a writable attached folder leave no trace here, so such a run is asked about instead.
      if (!diff && !active.writesOutside && !(await this.deps.worktreeManager.hasNewCommits(worktreePath, baseline))) {
        const failure: TaskFailure = { failureCode: "NO_CHANGES_PRODUCED", failureReason: TASK_FAILURE_REASONS.NO_CHANGES_PRODUCED };
        this.deps.repo.setTaskFailure(taskId, failure);
        this.persistEvidence(taskId, runId, { checks: [], audit: null, riskyFiles: [], diffLineCount: 0, failure });
        this.setTaskStatus(taskId, "failed");
        return;
      }
      const { artifact, evidence } = await this.collectEvidence(task, workspace, runId, context.membership?.id ?? null, context.skipVerification, diff);
      const trip = context.circuitBreaker?.checkDiffLines(evidence.diffLineCount);
      if (trip?.tripped) {
        this.pausedByTask.set(taskId, active);
        this.openInbox(taskId, runId, "doom_loop", "Diff limit exceeded", `${trip.reason}: ${evidence.diffLineCount} changed lines`, { fingerprint: trip.fingerprint, reason: trip.reason });
      } else if (!blocksMerge(evidence)) {
        // A clean exit is not proof of work: an agent that was denied a permission ends the same way.
        if (diff) this.setTaskStatus(taskId, "ready_to_merge");
        else this.openInbox(taskId, runId, "verification_failed", "No files changed",
          "No file in the task differs. Check the activity and any attached folder it can write to before accepting.",
          { artifactId: artifact.id, noChanges: true, emptyDiff: true });
      } else {
        this.openVerificationInbox(taskId, runId, artifact.id, !diff);
      }
    } catch (err: unknown) {
      const summary = scrubSecretsAndPii(toError(err).message).text.slice(0, 4000);
      const artifact = this.persistEvidence(taskId, runId, { checks: [], riskyFiles: [], diffLineCount: 0,
        audit: { reviewerMembershipId: null, reviewerAdapter: null, sameMembershipFallback: false, summary,
          findings: [{ severity: "high", summary }] } });
      this.openInbox(taskId, runId, "verification_failed", "Verification failed", summary, { artifactId: artifact.id, ...(emptyDiff && { emptyDiff }) });
    }
  }

  private openVerificationInbox(taskId: string, runId: string | null, artifactId: string, emptyDiff: boolean): void {
    this.openInbox(taskId, runId, "verification_failed", "Verification requires approval",
      "One or more verification checks or high-severity audit findings require review.", { artifactId, ...(emptyDiff && { emptyDiff: true }) });
  }

  async runManualVerify(taskId: string): Promise<Artifact> {
    const task = this.deps.repo.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    if (this.activeByTask.has(taskId) || this.transitioning.has(taskId) || task.status === "queued" || task.status === "running" || task.status === "verifying") throw new Error(`Task ${taskId} is busy`);
    if (this.deps.repo.models.continuation(taskId)) throw conflict("Choose a model from the task's quota approval.");
    const workspace = this.deps.repo.getTaskWorkspace(task);
    if (!workspace || !task.worktreePath || !fs.existsSync(task.worktreePath)) throw new Error("Task worktree directory does not exist");
    return this.withTransition(taskId, async () => {
      const last = this.deps.repo.listTaskRuns(taskId).at(-1);
      const diff = await this.deps.worktreeManager.getDiff(task.worktreePath!, taskDiffBase(task, workspace.mainBranch));
      const { artifact } = await this.collectEvidence(task, workspace, last?.id ?? null, last?.membershipId ?? null, false, diff, (saved, evidence) => {
        if (this.deps.repo.getTask(taskId)!.status === "ready_to_merge" && blocksMerge(evidence)) {
          this.openVerificationInbox(taskId, last?.id ?? null, saved.id, !diff);
        }
      });
      return artifact;
    });
  }

  private async handoff(
    from: ActiveRun,
    next: ProviderMembershipConfig,
    state: SelectionState,
    exhausted?: ReadonlySet<string>,
    excludeAccounts?: ReadonlySet<string>
  ): Promise<void> {
    // Yield so the transition is fully registered before listeners can react to run.handoff.
    await null;
    const { taskId, membership } = from.context;
    const announce = (toId: string) =>
      this.emitEvent(taskId, from.runId, "run.handoff", {
        summary: `Rate limit: ${membership!.id} to ${toId}`,
        fromMembershipId: membership!.id,
        toMembershipId: toId
      });
    let reservedId: string | null = next.id;
    try {
      const previous = exhausted ? this.deps.repo.getTaskRun(from.runId)! : undefined;
      if (!previous) announce(next.id);
      const extraExcluded = exhausted ?? excludeAccounts;
      const baseContext = extraExcluded
        ? { ...from.context, triedMemberships: new Set([...from.context.triedMemberships, ...extraExcluded]) }
        : from.context;
      const source = exhausted
        ? { ...baseContext, skills: await this.quotaSkills(from.context) }
        : await this.withTaskSkills(baseContext);
      let context = this.withWorkerModel(this.switchMembership(source, next), state, { kind: "auto" });
      if (from.context.modelChoice?.pick.kind === "ready") {
        const scored = await this.scoreTask(context.workspace, context.rawPrompt, context.profile);
        const routed = scored?.route(context.adapter.id);
        context = { ...context, model: routed?.model ?? null, effort: routed?.effort ?? null,
          tier: routed?.tier ?? "balanced", score: routed?.score ?? null };
      }
      for (;;) {
        const prompt = await this.handoffPrompt(context, from.recentLines, `Rate limit on ${membership!.id}`);
        if (this.stopRequested.has(taskId)) {
          this.deps.providerPool!.releaseSlot(reservedId!);
          this.setTaskStatus(taskId, "failed");
          return;
        }
        reservedId = null;
        try {
          await this.launchRun(context, { ...prompt, handoffFromRunId: from.runId,
            ...(previous && { quotaHandoff: { from: previous, reason: "rate_limit" } }) });
          break;
        } catch (err: unknown) {
          const fallback = this.nextAfterMissingBinary(context, err);
          if (!fallback) throw err;
          context = fallback.context;
          reservedId = context.membership!.id;
          if (!previous) announce(reservedId);
        }
      }
      if (this.stopRequested.has(taskId)) await this.killActive(taskId);
    } catch (err: unknown) {
      if (reservedId) this.deps.providerPool!.releaseSlot(reservedId);
      if (exhausted && !this.stopRequested.has(taskId)) {
        this.pauseAfterQuota(from);
        return;
      }
      this.setTaskStatus(taskId, "failed");
      throw err;
    }
  }

  private markCommentAddressed(commentId: string | undefined): void {
    if (!commentId || this.deps.repo.getDiffComment(commentId)?.status !== "open") return;
    const comment = this.deps.repo.updateDiffCommentStatus(commentId, "addressed")!;
    this.broadcast({ kind: "diff.comment.updated", comment });
  }

  private async handoffPrompt(context: RunContext, recentLines: string[], reason: string, reserve = 0): Promise<Required<Pick<LaunchRequest, "promptText" | "catalog" | "attachmentDirs">>> {
    const task = this.deps.repo.getTask(context.taskId);
    let diff: string;
    try {
      diff = await this.deps.worktreeManager.getDiff(context.worktreePath, taskDiffBase(task, context.workspace.mainBranch));
    } catch {
      diff = "(diff unavailable; inspect the worktree directly)";
    }
    // For this account: another CLI loads other skills by itself.
    const catalog = await this.catalogFor(context);
    const expand = (text: string) => expandAttachmentRefs(text, this.deps.dataDir, context.workspace.id);
    const original = expand(context.rawPrompt);
    const steering = context.steering.map(expand);
    const attachmentDirs = [...original.dirs, ...steering.flatMap(note => note.dirs)];
    const workspace = task && this.deps.repo.getTaskWorkspace(task) || context.workspace;
    const overhead = steering.length && context.adapter.id !== "codex-cli"
      ? promptCost(launchHints(context, workspace).coreHint) + attachmentArgvCost([...new Set(attachmentDirs)])
      : 0;
    const promptText = buildCleanHandoffPrompt({
      overhead,
      originalPrompt: original.text,
      diff: scrubSecretsAndPii(diff).text,
      recentLines: recentLines.map((line) => scrubSecretsAndPii(line).text),
      reason,
      // The new session knows nothing of the first prompt.
      chosenSkills: selectedBlock(context.skills),
      catalog: catalog?.block,
      skills: this.skillsText(context.profile, context.rawPrompt) || undefined,
      steering: steering.map(note => note.text),
      reserve,
      constraints:
        context.profile === "cross_review"
          ? "Do not edit files. This task is a read-only cross-review."
          : undefined
    });
    return { promptText, catalog, attachmentDirs };
  }

  setTaskStatus(taskId: string, status: Task["status"]): void {
    const previous = this.deps.repo.getTask(taskId)?.status;
    if (!previous) return;
    const task = this.deps.repo.runInTransaction(() => {
      if (previous === "queued" && status === "failed") this.deps.repo.models.setQueuedStart(taskId, null);
      return this.deps.repo.updateTaskStatus(taskId, status)!;
    });
    this.broadcast({ kind: "task.updated", task });
    if (previous !== status) this.notifySettled(task);
  }

  private notifySettled(task: Task): void {
    if (!["ready_to_merge", "done", "failed", "needs_approval"].includes(task.status)) return;
    try {
      this.deps.onTaskSettled?.(task);
    } catch (err: unknown) {
      console.error("[acp-daemon] task settled listener failed:", err);
    }
  }

  /** For conditions that are met again on every attempt. */
  private warnOnce(taskId: string, summary: string): void {
    const isKnown = this.deps.repo.listEventsByTask(taskId).some((event) => event.type === "task.warning" && event.payload.summary === summary);
    if (!isKnown) this.emitEvent(taskId, null, "task.warning", { summary });
  }

  emitEvent(
    taskId: string,
    runId: string | null,
    type: EventType,
    payload: Record<string, unknown>,
    logOffset: number | null = null
  ): void {
    if (this.deletingTasks.has(taskId) || !this.deps.repo.getTask(taskId)) return;
    const event = this.deps.repo.appendEvent({ taskId, runId, type, payload, logOffset });
    this.broadcast({ kind: "event", event });
  }
}
