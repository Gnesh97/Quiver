import type {
  AdapterCapabilities,
  AdapterCommand,
  AdapterContract,
  AdapterHealthResult,
  AdapterResumeInput,
  AdapterRunInput,
  ClassifiedError,
  ErrorRules,
  ParsedAdapterEvent
} from "@acp/shared";
import { clampEffort, EFFORT_ORDER } from "./effort-clamp.js";
import { classifyError, probeCliVersion } from "./error-classifier.js";

// Plan mode blocks non-read-only MCP tools even when allowed, so read-only MCP turns use dontAsk.
function claudePermissionMode(input: AdapterRunInput): string {
  if (!input.readOnly) return "acceptEdits";
  return input.mcpConfigFile ? "dontAsk" : "plan";
}

function claudeMcpArgs(input: AdapterRunInput): string[] {
  if (!input.mcpConfigFile) return [];
  return [
    "--mcp-config", input.mcpConfigFile,
    ...(input.readOnly ? ["--strict-mcp-config"] : []),
    "--allowedTools", "mcp__acp__*",
    ...(input.readOnly ? ["--disallowedTools", "Edit,Write,MultiEdit,NotebookEdit,Bash,PowerShell"] : [])
  ];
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
        if (rawType === "result" && parsed.is_error === true) {
          return {
            type: "run.error",
            summary: String(parsed.result ?? parsed.error ?? trimmed),
            data: parsed,
            highSignal: true,
            externalSessionId: sessionId
          };
        }
        if (rawType === "result") {
          return {
            type: "run.output",
            summary: String(parsed.result ?? "completed"),
            data: parsed,
            highSignal: true,
            externalSessionId: sessionId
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
        return {
          type: "run.output",
          summary: rawType,
          data: parsed,
          highSignal: false,
          externalSessionId: sessionId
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

  healthCheck(binaryOverride?: string): Promise<AdapterHealthResult> {
    return probeCliVersion(binaryOverride ?? this.binary);
  }

  classifyError(text: string, rules: ErrorRules): ClassifiedError {
    return classifyError(text, rules);
  }
}
