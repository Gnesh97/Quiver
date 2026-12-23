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
import { classifyError, probeCliVersion } from "./error-classifier.js";

export class AntigravityCliAdapter implements AdapterContract {
  readonly id = "antigravity-cli";
  readonly binary = "agy";
  readonly capabilities: AdapterCapabilities = {
    supportsJsonStream: true,
    supportsMidFlightSteering: false,
    supportsSessionResume: true,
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
        "accept-edits",
        ...extra,
        ...(input.settingsFile ? ["--settings", input.settingsFile] : [])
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
          if (result.status === "SUCCESS") return event("run.output", response || "completed");
          return event("run.error", String(result.error || result.status || "ERROR"));
        }

        if (eventName === "step_update" && step?.state === "DONE") {
          if (step.step_type === "tool") {
            const toolInfo = step.tool_info as { name?: unknown; error?: { message?: unknown; type?: unknown } } | undefined;
            const toolError = toolInfo?.error;
            if (toolError) {
              return event("run.error", String(toolError.message ?? toolError.type ?? step.tool_name ?? "tool_error"));
            }
            return event("run.tool", String(step.tool_name ?? toolInfo?.name ?? "tool"));
          }
          if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
            return event("run.output", step.text_delta.trim() || "agent_response");
          }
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

  healthCheck(binaryOverride?: string): Promise<AdapterHealthResult> {
    return probeCliVersion(binaryOverride ?? this.binary);
  }

  classifyError(text: string, rules: ErrorRules): ClassifiedError {
    return classifyError(text, rules);
  }
}
