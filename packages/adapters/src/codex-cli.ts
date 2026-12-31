import { codexEfforts } from "@acp/shared";
import type {
  AdapterCapabilities,
  AdapterCommand,
  AdapterContract,
  AdapterHealthResult,
  AdapterMcpBridgeConfig,
  AdapterResumeInput,
  AdapterRunInput,
  ClassifiedError,
  EffortLevel,
  ErrorRules,
  ParsedAdapterEvent,
  TokenUsage
} from "@acp/shared";
import { clampEffort } from "./effort-clamp.js";
import { classifyError, probeCliVersion } from "./error-classifier.js";
import { asRecord, tokenUsage } from "./usage.js";

function effectiveEffort(model: string | null | undefined, effort: EffortLevel): EffortLevel {
  return clampEffort(effort, codexEfforts(model));
}

function modelEffortArgs(input: AdapterRunInput): string[] {
  return [
    ...(input.model ? ["-m", input.model] : []),
    ...(input.effort ? ["-c", `model_reasoning_effort="${effectiveEffort(input.model, input.effort)}"`] : [])
  ];
}

// JSON string/array literals are valid TOML, including escaped Windows backslashes.
function codexMcpArgs(bridge: AdapterMcpBridgeConfig | undefined): string[] {
  if (!bridge) return [];
  const prefix = `mcp_servers.${bridge.serverName}`;
  // Only env names go into argv; Codex forwards the values from its own environment.
  const envKeys = Object.keys(bridge.env);
  return [
    "-c", `${prefix}.command=${JSON.stringify(bridge.command)}`,
    "-c", `${prefix}.args=${JSON.stringify(bridge.args)}`,
    ...(envKeys.length > 0 ? ["-c", `${prefix}.env_vars=${JSON.stringify(envKeys)}`] : [])
  ];
}

function codexSandbox(input: AdapterRunInput): string {
  return input.readOnly || input.permissionMode === "ask" ? "read-only" : "workspace-write";
}

function codexWritableArgs(input: AdapterRunInput, isResume: boolean): string[] {
  if (codexSandbox(input) === "read-only" || !input.writableDirs?.length) return [];
  if (!isResume) return input.writableDirs.flatMap(dir => ["--add-dir", dir]);
  return ["-c", "sandbox_workspace_write.writable_roots=" + JSON.stringify(input.writableDirs)];
}

function approvalArgs(input: AdapterRunInput): string[] {
  if (input.readOnly) return [];
  if (input.permissionMode === "ask") return ["-c", 'approval_policy="on-request"'];
  if (input.permissionMode === "full_auto") return ["-c", 'approval_policy="never"'];
  return [];
}

// --sandbox does not cover MCP servers, so read-only MCP turns load none from the user's config.
function isolationArgs(input: AdapterRunInput): string[] {
  if (!input.readOnly || !input.mcpBridge) return [];
  // Without a Windows sandbox mode every shell command is rejected, even reads. Ignored on other platforms.
  return ["--ignore-user-config", "-c", 'windows.sandbox="unelevated"'];
}

export class CodexCliAdapter implements AdapterContract {
  readonly id = "codex-cli";
  // Windows .exe/.cmd shim resolution is handled shell-free by resolveExecutable in @acp/core.
  readonly binary = "codex";
  readonly usageIsSessionTotal = true;
  readonly capabilities: AdapterCapabilities = {
    supportsJsonStream: true,
    supportsMidFlightSteering: false,
    supportsSessionResume: true,
    supportsMcpInjection: true,
    supportsEffortFlag: true,
    supportsApprovalHook: false
  };

  buildCommand(input: AdapterRunInput): AdapterCommand {
    return {
      command: this.binary,
      args: [
        "exec", "--json", "--color", "never", "--sandbox", codexSandbox(input),
        "-C", input.cwd, ...approvalArgs(input), ...isolationArgs(input), ...codexWritableArgs(input, false),
        ...modelEffortArgs(input), ...codexMcpArgs(input.mcpBridge), "--", input.prompt
      ],
      cwd: input.cwd
    };
  }

  buildResumeCommand(input: AdapterResumeInput): AdapterCommand {
    // codex exec resume does not accept -C, --sandbox, or --color; cwd is supplied via spawn options.
    return {
      command: this.binary,
      args: [
        "exec", "resume", "--json", "-c", `sandbox_mode="${codexSandbox(input)}"`,
        ...approvalArgs(input), ...isolationArgs(input), ...codexWritableArgs(input, true), input.sessionId,
        ...modelEffortArgs(input), ...codexMcpArgs(input.mcpBridge), "--", input.prompt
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
        const item = parsed.item as Record<string, unknown> | undefined;
        const threadId = typeof parsed.thread_id === "string" ? parsed.thread_id : undefined;
        if (rawType.includes("error") || rawType === "turn.failed") {
          return {
            type: "run.error",
            summary: String(asRecord(parsed.error)?.message ?? parsed.message ?? trimmed),
            data: parsed,
            highSignal: true,
            externalSessionId: threadId
          };
        }
        if (item && typeof item.type === "string" && item.type.includes("tool")) {
          return {
            type: "run.tool",
            summary: String(item.name ?? item.tool ?? item.type),
            data: parsed,
            highSignal: true,
            externalSessionId: threadId
          };
        }
        const isAgentMessage = item?.type === "agent_message" && typeof item.text === "string";
        const text = isAgentMessage ? String(item.text) : rawType;
        return {
          type: "run.output",
          summary: text,
          data: parsed,
          highSignal: isAgentMessage,
          externalSessionId: threadId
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
    const usage = data.type === "turn.completed" ? asRecord(data.usage) : null;
    if (!usage) return null;
    // Codex counts the cached tokens inside input_tokens.
    const input = Math.max(0, Number(usage.input_tokens ?? 0) - Number(usage.cached_input_tokens ?? 0));
    return tokenUsage(input, usage.cached_input_tokens, usage.output_tokens);
  }

  healthCheck(binaryOverride?: string, env?: NodeJS.ProcessEnv): Promise<AdapterHealthResult> {
    return probeCliVersion(binaryOverride ?? this.binary, undefined, env);
  }

  effectiveEffort(model: string | null, effort: EffortLevel): EffortLevel {
    return effectiveEffort(model, effort);
  }

  classifyError(text: string, rules: ErrorRules): ClassifiedError {
    return classifyError(text, rules);
  }
}
