import type {
  AdapterCapabilities,
  AdapterCommand,
  AdapterContract,
  AdapterHealthResult,
  AdapterResumeInput,
  AdapterRunInput,
  ClassifiedError,
  ErrorRules,
  ParsedAdapterEvent,
  QuotaWindow,
  TokenUsage
} from "@acp/shared";
import { clampEffort, EFFORT_ORDER } from "./effort-clamp.js";
import { classifyError, probeCliVersion } from "./error-classifier.js";
import { asRecord, isoFromSeconds, tokenUsage } from "./usage.js";

const LIMIT_STATUS = new Map<unknown, QuotaWindow["status"]>([
  ["allowed", "ok"], ["allowed_warning", "warning"], ["rejected", "exhausted"]
]);

// Plan mode blocks non-read-only MCP tools even when allowed, so read-only MCP turns use dontAsk.
function claudePermissionMode(input: AdapterRunInput): string {
  if (input.readOnly) return input.mcpConfigFile ? "dontAsk" : "plan";
  if (input.permissionMode === "ask") return "plan";
  if (input.permissionMode === "full_auto") return "bypassPermissions";
  return "acceptEdits";
}

function claudeMcpArgs(input: AdapterRunInput): string[] {
  if (!input.mcpConfigFile) return [];
  const tools = input.allowReadOnlyShell && input.settingsFile ? "Read,Grep,Glob,Bash,PowerShell" : "Read,Grep,Glob";
  return [
    "--mcp-config", input.mcpConfigFile,
    ...(input.readOnly ? ["--strict-mcp-config"] : []),
    "--allowedTools", "mcp__acp__*",
    ...(input.readOnly ? ["--tools", tools] : [])
  ];
}

// --add-dir takes several values: one flag per folder, and the list must be followed by a flag or `--`.
function claudeDirArgs(input: AdapterRunInput): string[] {
  return (input.addDirs ?? []).flatMap((dir) => ["--add-dir", dir]);
}

function quiverDenials(message: unknown): NonNullable<ParsedAdapterEvent["denied"]> {
  const denied: NonNullable<ParsedAdapterEvent["denied"]> = [];
  const blocks = asRecord(message)?.content;
  if (!Array.isArray(blocks)) return denied;
  for (const value of blocks) {
    const block = asRecord(value);
    if (block?.type !== "tool_result" || block.is_error !== true) continue;
    const parts = Array.isArray(block.content) ? block.content : [{ text: block.content }];
    for (const part of parts) {
      const text = asRecord(part)?.text;
      if (typeof text !== "string") continue;
      const reason = text.split(/\r?\n/).find((line) => line.includes("Blocked by Quiver:"));
      if (reason) {
        const toolUseId = block.tool_use_id;
        denied.push({ target: "", reason, ...(typeof toolUseId === "string" && { toolUseId }) });
        break;
      }
    }
  }
  return denied;
}

export class ClaudeCodeAdapter implements AdapterContract {
  readonly id = "claude-code";
  // Windows .exe/.cmd shim resolution is handled shell-free by resolveExecutable in @acp/core.
  readonly binary = "claude";
  readonly capabilities: AdapterCapabilities = {
    supportsJsonStream: true,
    supportsMidFlightSteering: false,
    supportsSessionResume: true,
    supportsMcpInjection: true,
    supportsEffortFlag: true,
    supportsApprovalHook: true
  };

  buildCommand(input: AdapterRunInput): AdapterCommand {
    return {
      command: this.binary,
      args: [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        claudePermissionMode(input),
        ...claudeMcpArgs(input),
        ...(input.settingsFile ? ["--settings", input.settingsFile] : []),
        ...(input.model ? ["--model", input.model] : []),
        ...(input.effort ? ["--effort", clampEffort(input.effort, EFFORT_ORDER)] : []),
        ...claudeDirArgs(input),
        "--",
        input.prompt
      ],
      cwd: input.cwd
    };
  }

  buildResumeCommand(input: AdapterResumeInput): AdapterCommand {
    return {
      command: this.binary,
      args: [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        claudePermissionMode(input),
        "--resume",
        input.sessionId,
        ...claudeMcpArgs(input),
        ...(input.settingsFile ? ["--settings", input.settingsFile] : []),
        ...(input.model ? ["--model", input.model] : []),
        ...(input.effort ? ["--effort", clampEffort(input.effort, EFFORT_ORDER)] : []),
        ...claudeDirArgs(input),
        "--",
        input.prompt
      ],
      cwd: input.cwd
    };
  }

  parseLine(line: string, stream: "stdout" | "stderr"): ParsedAdapterEvent {
    const trimmed = line.trim();
    if (stream === "stdout" && trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        const rawType = typeof parsed.type === "string" ? parsed.type : "event";
        const sessionId = typeof parsed.session_id === "string" ? parsed.session_id : undefined;

        if (rawType === "error") {
          return {
            type: "run.error",
            summary: String(parsed.error ?? parsed.message ?? trimmed),
            data: parsed,
            highSignal: true,
            externalSessionId: sessionId
          };
        }
        if (rawType === "result") {
          const isError = parsed.is_error === true;
          const denials = Array.isArray(parsed.permission_denials) ? parsed.permission_denials : [];
          const denied = denials.map((value) => {
            const entry = asRecord(value);
            const input = asRecord(entry?.tool_input);
            const target = [input?.command, input?.file_path, entry?.tool_name]
              .find((item): item is string => typeof item === "string" && item.length > 0) ?? "tool";
            return { target, reason: "Not allowed in this permission mode" };
          });
          return {
            type: isError ? "run.error" : "run.output",
            summary: String(parsed.result ?? (isError ? parsed.error ?? trimmed : "completed")),
            data: parsed,
            highSignal: true,
            externalSessionId: sessionId,
            ...(denied.length > 0 ? { denied } : {})
          };
        }
        if (rawType === "assistant") {
          const message = parsed.message as { content?: Array<Record<string, unknown>> } | undefined;
          const blocks = message?.content ?? [];
          const toolBlock = blocks.find((b) => b.type === "tool_use");
          if (toolBlock) {
            return {
              type: "run.tool",
              summary: String(toolBlock.name ?? "tool_use"),
              data: parsed,
              highSignal: true,
              externalSessionId: sessionId
            };
          }
          const textBlock = blocks.find((b) => b.type === "text" && typeof b.text === "string");
          if (textBlock) {
            return {
              type: "run.output",
              summary: String(textBlock.text),
              data: parsed,
              highSignal: true,
              externalSessionId: sessionId
            };
          }
        }
        const denied = rawType === "user" ? quiverDenials(parsed.message) : [];
        return {
          type: "run.output",
          summary: rawType,
          data: parsed,
          highSignal: denied.length > 0,
          externalSessionId: sessionId,
          ...(denied.length > 0 ? { denied } : {})
        };
      } catch {
        // Fall through to plain line handling
      }
    }
    return {
      type: stream === "stderr" ? "run.error" : "run.output",
      summary: trimmed,
      data: { stream, raw: line },
      highSignal: stream === "stderr"
    };
  }

  readUsage(data: Record<string, unknown>): TokenUsage | null {
    // Only the final result: assistant messages carry usage too and would be counted twice.
    const usage = data.type === "result" ? asRecord(data.usage) : null;
    if (!usage) return null;
    const input = Number(usage.input_tokens ?? 0) + Number(usage.cache_creation_input_tokens ?? 0);
    return tokenUsage(input, usage.cache_read_input_tokens, usage.output_tokens);
  }

  readQuota(data: Record<string, unknown>, now: Date): QuotaWindow[] {
    const info = data.type === "rate_limit_event" ? asRecord(data.rate_limit_info) : null;
    const status = LIMIT_STATUS.get(info?.status);
    const type = String(info?.rateLimitType);
    // A model-specific week (seven_day_opus) says nothing about the account until it is used up.
    const weekly = type === "seven_day" || (type.startsWith("seven_day_") && status === "exhausted");
    const window = type === "five_hour" ? "five_hour" : weekly ? "weekly" : null;
    if (!info || !status || !window) return [];
    const { utilization, resetsAt } = info;
    return [{
      window,
      // Usually absent. A value outside 0..1 is in an unknown unit.
      usedRatio: typeof utilization === "number" && utilization >= 0 && utilization <= 1 ? utilization : null,
      // Seen both in seconds and in milliseconds.
      resetsAt: typeof resetsAt === "number" ? isoFromSeconds(resetsAt < 1e12 ? resetsAt : resetsAt / 1000) : null,
      status,
      observedAt: now.toISOString()
    }];
  }

  healthCheck(binaryOverride?: string, env?: NodeJS.ProcessEnv): Promise<AdapterHealthResult> {
    return probeCliVersion(binaryOverride ?? this.binary, undefined, env);
  }

  classifyError(text: string, rules: ErrorRules): ClassifiedError {
    return classifyError(text, rules);
  }
}
