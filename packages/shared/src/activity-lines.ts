export type ActivityKind = "edit" | "command" | "read" | "tool" | "message" | "handoff" | "guide" | "error" | "other";

type Json = Record<string, unknown>;
export type ParsedLine =
  | { row: { kind: ActivityKind; text: string; ok: boolean | null; detail: string }; callId?: string }
  | { result: { callId: string; ok: boolean; detail: string } }
  | { final: string }
  | { raw: string; stderr: boolean };

const object = (value: unknown): Json | undefined => typeof value === "object" && value !== null ? value as Json : undefined;
const str = (value: unknown): string => typeof value === "string" ? value : "";
const row = (kind: ActivityKind, text: string, ok: boolean | null = null, detail = ""): ParsedLine => ({ row: { kind, text, ok, detail } });

/** What a named tool did, from the arguments the CLIs give it. */
function toolRow(name: string, input: Json | undefined, ok: boolean | null, detail: string): ParsedLine {
  const command = str(input?.command) || str(input?.CommandLine);
  const file = str(input?.file_path) || str(input?.path) || str(input?.AbsolutePath) || str(input?.TargetFile);
  if (command) return row("command", `Ran ${command}`, ok, detail);
  if (file && /edit|write|replace|patch/i.test(name)) return row("edit", `Edited ${file}`, ok, detail);
  if (file && /read|view|open/i.test(name)) return row("read", `Read ${file}`, ok, detail);
  const query = str(input?.pattern) || str(input?.query);
  if (query) return row("read", `Searched for ${query}`, ok, detail);
  return row("tool", `Used ${name}`, ok, detail);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((block) => str(object(block)?.text)).filter(Boolean).join("\n") : "";
}

function fromCodex(type: string, json: Json): ParsedLine[] {
  if (type.includes("error") || type === "turn.failed") return [row("error", str(json.message) || str(object(json.error)?.message) || "The run failed", false)];
  const item = object(json.item);
  if (type !== "item.completed" || !item) return [];
  const itemType = str(item.type);
  if (itemType === "agent_message") return [row("message", str(item.text))];
  // Codex sends notices about its own settings as error items too; the run goes on after them.
  if (itemType === "error" && item.severity === "warning") return [row("other", `Warning: ${str(item.message)}`, null, str(item.message))];
  if (itemType === "error") return [row("error", str(item.message) || "The run failed", false)];
  if (itemType === "command_execution") {
    const ok = typeof item.exit_code === "number" ? item.exit_code === 0 : null;
    return [row("command", `Ran ${str(item.command)}`, ok, str(item.aggregated_output))];
  }
  if (itemType === "file_change" && Array.isArray(item.changes)) {
    return item.changes.map((change) => row("edit", `Edited ${str(object(change)?.path)}`, item.status === "failed" ? false : null));
  }
  if (itemType === "web_search") return [row("read", `Searched the web for ${str(item.query)}`)];
  if (itemType.includes("tool")) return [toolRow(str(item.tool) || str(item.name) || itemType, object(item.arguments), item.status === "failed" ? false : null, "")];
  return [];
}

function fromClaude(type: string, json: Json): ParsedLine[] {
  const content = object(json.message)?.content;
  const blocks = Array.isArray(content) ? content.map(object).filter((block): block is Json => Boolean(block)) : [];
  if (type === "assistant") {
    return blocks.flatMap((block): ParsedLine[] => {
      if (block.type === "text" && str(block.text)) return [row("message", str(block.text))];
      if (block.type !== "tool_use") return [];
      const parsed = toolRow(str(block.name), object(block.input), null, "");
      return ["row" in parsed ? { ...parsed, callId: str(block.id) } : parsed];
    });
  }
  if (type === "user") {
    return blocks.filter((block) => block.type === "tool_result")
      .map((block) => ({ result: { callId: str(block.tool_use_id), ok: block.is_error !== true, detail: textOf(block.content) } }));
  }
  if (type === "result" && json.is_error === true) return [row("error", str(json.result) || str(json.error) || "The run failed", false)];
  if (type === "result" && str(json.result).trim()) return [{ final: str(json.result).trim() }];
  return [];
}

function fromAntigravity(event: string, json: Json): ParsedLine[] {
  if (event === "result") {
    const result = object(json.result);
    if (result && result.status !== "SUCCESS") return [row("error", str(result.error) || "The run failed", false)];
    return str(result?.response).trim() ? [{ final: str(result?.response).trim() }] : [];
  }
  const step = object(json.step_update);
  if (event !== "step_update" || step?.state !== "DONE") return [];
  if (step.step_type === "agent_response") return str(step.text_delta).trim() ? [row("message", str(step.text_delta).trim())] : [];
  if (step.step_type !== "tool") return [];
  const info = object(step.tool_info);
  const error = object(info?.error);
  return [toolRow(str(step.tool_name) || str(info?.name), object(info?.parameters), !error, str(error?.message) || str(info?.output))];
}

export function parseActivityLine(line: string, stream: "stdout" | "stderr"): ParsedLine[] {
  const stderr = stream === "stderr";
  if (!stderr && line.trimStart().startsWith("{")) {
    try {
      const json = JSON.parse(line) as Json;
      if (typeof json.event === "string") return fromAntigravity(json.event, json);
      const type = str(json.type);
      if (type === "assistant" || type === "user" || type === "result" || type === "system") return fromClaude(type, json);
      return fromCodex(type, json);
    } catch {
      // A cut or broken line is shown as it came.
    }
  }
  return [{ raw: line, stderr }];
}
