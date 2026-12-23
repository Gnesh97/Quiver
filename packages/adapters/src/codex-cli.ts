import type { AdapterCapabilities, AdapterCommand, AdapterContract, AdapterRunInput, ParsedAdapterEvent } from "@acp/shared";

export class CodexCliAdapter implements AdapterContract {
  readonly id = "codex-cli";
  // Windows .exe/.cmd shim resolution is handled shell-free by resolveExecutable in @acp/core.
  readonly binary = "codex";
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
      args: ["exec", "--json", "--color", "never", "--sandbox", "workspace-write", "-C", input.cwd, "--", input.prompt],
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
        if (rawType.includes("error")) {
          return {
            type: "run.error",
            summary: String(parsed.message ?? trimmed),
            data: parsed,
            highSignal: true
          };
        }
        if (item && typeof item.type === "string" && item.type.includes("tool")) {
          return {
            type: "run.tool",
            summary: String(item.name ?? item.type),
            data: parsed,
            highSignal: true
          };
        }
        const isAgentMessage = item?.type === "agent_message" && typeof item.text === "string";
        const text = isAgentMessage ? String(item.text) : rawType;
        return {
          type: "run.output",
          summary: text,
          data: parsed,
          highSignal: isAgentMessage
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
}
