import type {
  AdapterCapabilities, ClassifiedError, EffortLevel, ErrorRules, EventType, PermissionMode, QuotaWindow, TokenUsage
} from "./schemas.js";

export interface AdapterMcpBridgeConfig {
  serverName: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface AdapterRunInput {
  cwd: string;
  prompt: string;
  settingsFile?: string;
  addDirs?: string[];
  writableDirs?: string[];
  mcpConfigFile?: string;
  mcpBridge?: AdapterMcpBridgeConfig;
  model?: string;
  effort?: EffortLevel;
  readOnly?: boolean;
  allowReadOnlyShell?: boolean;
  permissionMode?: PermissionMode;
}

export interface AdapterResumeInput {
  cwd: string;
  sessionId: string;
  prompt: string;
  settingsFile?: string;
  addDirs?: string[];
  writableDirs?: string[];
  mcpConfigFile?: string;
  mcpBridge?: AdapterMcpBridgeConfig;
  model?: string;
  effort?: EffortLevel;
  readOnly?: boolean;
  allowReadOnlyShell?: boolean;
  permissionMode?: PermissionMode;
}

export interface AdapterCommand {
  command: string;
  args: string[];
  cwd: string;
}

export interface AdapterHealthResult {
  ok: boolean;
  version: string | null;
  error: string | null;
  /** The CLI did not answer in time, which is not the same as not being there. */
  timedOut?: boolean;
}

export interface ParsedAdapterEvent {
  type: EventType;
  summary: string;
  data: Record<string, unknown>;
  highSignal: boolean;
  externalSessionId?: string;
  /** Calls the CLI refused. `target` is the command or path, or the tool name when the CLI gives no more. */
  denied?: { target: string; reason: string; toolUseId?: string }[];
}

export interface AdapterContract {
  readonly id: string;
  readonly binary: string;
  readonly capabilities: AdapterCapabilities;
  buildCommand(input: AdapterRunInput): AdapterCommand;
  buildResumeCommand(input: AdapterResumeInput): AdapterCommand;
  parseLine(line: string, stream: "stdout" | "stderr"): ParsedAdapterEvent;
  healthCheck(binaryOverride?: string, env?: NodeJS.ProcessEnv): Promise<AdapterHealthResult>;
  classifyError(text: string, rules: ErrorRules): ClassifiedError;
  /** The effort a launch really uses, for an adapter whose models do not all take every level. */
  effectiveEffort?(model: string | null, effort: EffortLevel): EffortLevel;
  /** The tokens a parsed line (`ParsedAdapterEvent.data`) reports, or null. */
  readUsage?(data: Record<string, unknown>): TokenUsage | null;
  /** True when `readUsage` returns the whole session's running total, so a resumed run reports earlier turns again. */
  usageIsSessionTotal?: boolean;
  /** The account limits a parsed line reports, or []. */
  readQuota?(data: Record<string, unknown>, now: Date): QuotaWindow[];
}
