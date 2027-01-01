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
  TokenUsage
} from "@acp/shared";
import { clampEffort, EFFORT_ORDER } from "./effort-clamp.js";
import { classifyError, probeCliVersion } from "./error-classifier.js";
import { asRecord, tokenUsage } from "./usage.js";

const PERMISSION_DENIAL_REASON = "Not allowed in this permission mode";

function antigravityPermissionMode(input: AdapterRunInput): string {
  // Plan mode prompts for MCP writes, so read-only MCP turns rely on the deny rules in settings.
  if (input.readOnly) return input.mcpBridge && input.settingsFile ? "accept-edits" : "plan";
  if (input.permissionMode === "ask") return "plan";
  return input.permissionMode === "full_auto" ? "auto" : "accept-edits";
}

export class AntigravityCliAdapter implements AdapterContract {
  readonly id = "antigravity-cli";
  readonly binary = "agy";
  readonly usageIsSessionTotal = true;
  readonly capabilities: AdapterCapabilities = {
    supportsJsonStream: true,
    supportsMidFlightSteering: false,
    supportsSessionResume: true,
    // agy 1.6.3 rejects mcpServers in --settings; the daemon writes <cwd>/.agents/mcp_config.json instead.
    supportsMcpInjection: true,
    supportsEffortFlag: true,
    supportsApprovalHook: true
  };

  buildCommand(input: AdapterRunInput): AdapterCommand {
    return this.command(input, []);
  }

  buildResumeCommand(input: AdapterResumeInput): AdapterCommand {
    return this.command(input, ["--conversation", input.sessionId]);
  }

  private command(input: AdapterRunInput, extra: string[]): AdapterCommand {
    return {
      command: this.binary,
      args: [
        "-p",
        input.prompt,
        "--output-format",
        "stream-json",
        "--mode",
        antigravityPermissionMode(input),
        ...(input.addDirs ?? []).flatMap((dir) => ["--add-dir", dir]),
        ...extra,
        ...(input.settingsFile ? ["--settings", input.settingsFile] : []),
        ...(input.model ? ["--model", input.model] : []),
        ...(input.effort ? ["--effort", clampEffort(input.effort, EFFORT_ORDER)] : [])
      ],
      cwd: input.cwd
    };
  }

  parseLine(line: string, stream: "stdout" | "stderr"): ParsedAdapterEvent {
    const trimmed = line.trim();
    if (stream === "stdout" && trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        const eventName = typeof parsed.event === "string" ? parsed.event : "";
        const step = parsed.step_update as Record<string, unknown> | undefined;
        const result = parsed.result as Record<string, unknown> | undefined;
        const conversationId = [parsed.conversation_id, step?.conversation_id, result?.conversation_id].find(
          (id): id is string => typeof id === "string"
        );
        const event = (type: ParsedAdapterEvent["type"], summary: string, highSignal = true): ParsedAdapterEvent => ({
          type,
          summary,
          data: parsed,
          highSignal,
          externalSessionId: conversationId
        });

        if (eventName === "result" && result) {
          const response = typeof result.response === "string" ? result.response.trim() : "";
          const denials = Array.isArray(result.denied_actions) ? result.denied_actions : [];
          const denied = denials.map((item) => {
            const entry = asRecord(item);
            const target = String(entry?.action ?? entry?.display_name ?? "tool");
            return { target, reason: PERMISSION_DENIAL_REASON };
          });
          const succeeded = result.status === "SUCCESS";
          if (succeeded && !response && denied.length > 0) {
            const actions = Array.from(new Set(denied.map(({ target }) => target)));
            return { ...event("run.error", `Headless permission denied: ${actions.join(", ")}`), denied };
          }
          const resultEvent = succeeded
            ? event("run.output", response || "completed")
            : event("run.error", String(result.error || result.status || "ERROR"));
          return denied.length > 0 ? { ...resultEvent, denied } : resultEvent;
        }

        if (eventName === "step_update" && step?.step_type === "tool") {
          const toolInfo = step.tool_info as { name?: unknown; parameters?: unknown; error?: { message?: unknown; type?: unknown } } | undefined;
          if (step.state === "ACTIVE") {
            return event("run.tool", String(step.tool_name ?? toolInfo?.name ?? "tool"), false);
          }
          if (step.state === "DONE" || step.state === "ERROR") {
            const toolError = toolInfo?.error;
            if (toolError || step.state === "ERROR") {
              const toolEvent = event("run.error", String(toolError?.message ?? toolError?.type ?? step.tool_name ?? toolInfo?.name ?? "tool_error"));
              if (step.state === "ERROR" && typeof toolError?.message === "string" && toolError.message.startsWith("permission check failed")) {
                const parameters = asRecord(toolInfo?.parameters);
                const target = String(parameters?.CommandLine ?? parameters?.file_path ?? step.tool_name ?? toolInfo?.name ?? "tool");
                return { ...toolEvent, denied: [{ target, reason: PERMISSION_DENIAL_REASON }] };
              }
              return toolEvent;
            }
            return event("run.tool", String(step.tool_name ?? toolInfo?.name ?? "tool"));
          }
        }
        if (eventName === "step_update" && step?.state === "DONE" && step.step_type === "agent_response" && typeof step.text_delta === "string") {
          return event("run.output", step.text_delta.trim() || "agent_response");
        }

        return event("run.output", eventName || "event", false);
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
    const usage = data.event === "result" ? asRecord(asRecord(data.result)?.usage) : null;
    if (!usage) return null;
    const output = Number(usage.output_tokens ?? 0);
    // Measured on agy 1.6.7: input_tokens does not include cache_read_tokens (which can exceed it), so nothing is subtracted.
    return tokenUsage(usage.input_tokens, usage.cache_read_tokens, output);
  }

  healthCheck(binaryOverride?: string, env?: NodeJS.ProcessEnv): Promise<AdapterHealthResult> {
    return probeCliVersion(binaryOverride ?? this.binary, undefined, env);
  }

  classifyError(text: string, rules: ErrorRules): ClassifiedError {
    const classified = classifyError(text, rules);
    // agy counts third-party models apart from Gemini.
    return /third-party quota reached/i.test(text) ? { ...classified, modelScoped: true } : classified;
  }
}
