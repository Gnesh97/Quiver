import type { Event, TaskRun } from "@acp/shared";
import { handoffText } from "./copy";
import type { LogLine } from "./log-merge";

export type ActivityKind = "edit" | "command" | "read" | "tool" | "message" | "handoff" | "guide" | "error" | "other";

export interface ActivityRow {
  id: string;
  kind: ActivityKind;
  text: string;
  ok: boolean | null;
  detail: string;
}

export interface ActivityGroup {
  kind: "group";
  id: string;
  label: string;
  rows: ActivityRow[];
}

function isStep(row: ActivityRow | undefined): boolean {
  return !!row && row.ok !== false && (row.kind === "read" || row.kind === "command" || row.kind === "tool");
}

function groupLabel(rows: ActivityRow[]): string {
  const reads = rows.filter((row) => row.kind === "read").length;
  const commands = rows.filter((row) => row.kind === "command").length;
  const tools = rows.filter((row) => row.kind === "tool").length;
  const parts = [
    reads && `read ${reads} file${reads === 1 ? "" : "s"}`,
    commands && `ran ${commands} command${commands === 1 ? "" : "s"}`,
    tools && `used ${tools} tool${tools === 1 ? "" : "s"}`
  ];
  const label = parts.filter(Boolean).join(", ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function groupRows(rows: ActivityRow[], running: boolean): (ActivityRow | ActivityGroup)[] {
  const items: (ActivityRow | ActivityGroup)[] = [];
  const end = running ? rows.length - 1 : rows.length;
  let start = 0;
  for (let i = 0; i <= end; i++) {
    const row = rows[i];
    const brief = row?.kind === "message" && row.ok !== false && row.text.length <= 200
      && !/\n[^\S\n]*\n/.test(row.text) && isStep(rows[i + 1]);
    if (i < end && (isStep(row) || brief)) continue;
    const steps = rows.slice(start, i);
    if (steps.filter(isStep).length >= 3) {
      items.push({ kind: "group", id: steps[0]!.id, label: groupLabel(steps), rows: steps });
    } else {
      items.push(...steps);
    }
    if (row) items.push(row);
    start = i + 1;
  }
  return items;
}

type Json = Record<string, unknown>;
type Parsed =
  | { row: Omit<ActivityRow, "id">; callId?: string }
  | { result: { callId: string; ok: boolean; detail: string } }
  | { final: string }
  | { raw: string; stderr: boolean };

const object = (value: unknown): Json | undefined => typeof value === "object" && value !== null ? value as Json : undefined;
const str = (value: unknown): string => typeof value === "string" ? value : "";
const row = (kind: ActivityKind, text: string, ok: boolean | null = null, detail = ""): Parsed => ({ row: { kind, text, ok, detail } });

/** What a named tool did, from the arguments the CLIs give it. */
function toolRow(name: string, input: Json | undefined, ok: boolean | null, detail: string): Parsed {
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

function fromCodex(type: string, json: Json): Parsed[] {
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

function fromClaude(type: string, json: Json): Parsed[] {
  const content = object(json.message)?.content;
  const blocks = Array.isArray(content) ? content.map(object).filter((block): block is Json => Boolean(block)) : [];
  if (type === "assistant") {
    return blocks.flatMap((block): Parsed[] => {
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

function fromAntigravity(event: string, json: Json): Parsed[] {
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

function parseLine(entry: LogLine): Parsed[] {
  const stderr = entry.stream === "stderr";
  if (!stderr && entry.line.trimStart().startsWith("{")) {
    try {
      const json = JSON.parse(entry.line) as Json;
      if (typeof json.event === "string") return fromAntigravity(json.event, json);
      const type = str(json.type);
      if (type === "assistant" || type === "user" || type === "result" || type === "system") return fromClaude(type, json);
      return fromCodex(type, json);
    } catch {
      // A cut or broken line is shown as it came.
    }
  }
  return [{ raw: entry.line, stderr }];
}

// Log entries keep their identity between updates, so a line is read once.
const cache = new WeakMap<LogLine, Parsed[]>();

function eventRow(event: Event, accountLabels: Readonly<Record<string, string>>): ActivityRow | null {
  const id = `event:${event.id}`;
  if (event.type === "run.handoff") {
    const from = str(event.payload.fromMembershipId);
    const to = str(event.payload.toMembershipId);
    const model = str(event.payload.toModel);
    return { id, kind: "handoff", text: handoffText(accountLabels[from] ?? from, accountLabels[to] ?? to, model), ok: null, detail: "" };
  }
  if (event.type === "skill.selected") return { id, kind: "guide", text: `Added skill: ${str(event.payload.name)}`, ok: null, detail: "" };
  if (event.type === "skill.used") return { id, kind: "other", text: `Used skill: ${str(event.payload.name)}`, ok: null, detail: "" };
  if (event.type === "run.steered") return { id, kind: "guide", text: `Steered: "${str(event.payload.summary)}"`, ok: null, detail: "" };
  return null;
}

export function activityRows(runs: Pick<TaskRun, "id">[], logsByRun: Record<string, LogLine[]>, events: Event[], accountLabels: Readonly<Record<string, string>> = {}, pausedRunId?: string | null): ActivityRow[] {
  const rows: ActivityRow[] = [];
  for (const event of events) {
    if (event.runId === null && event.type === "run.steered") rows.push(eventRow(event, accountLabels)!);
  }
  for (const run of runs) {
    const calls = new Map<string, ActivityRow>();
    let output = null as ActivityRow | null;
    let lastMessage = "";
    // A chosen skill is part of the task's prompt, so it comes before what the run did.
    const own = events.filter((event) => event.runId === run.id);
    const interrupted = run.id === pausedRunId || own.some((event) => event.type === "run.handoff");
    for (const event of own.filter((e) => e.type === "skill.selected")) rows.push(eventRow(event, accountLabels)!);
    for (const entry of logsByRun[run.id] ?? []) {
      let parsed = cache.get(entry);
      if (!parsed) cache.set(entry, parsed = parseLine(entry));
      for (const [index, item] of parsed.entries()) {
        if ("raw" in item) {
          const text = item.stderr ? "Messages from the tool" : "Output";
          if (output?.text === text) output.detail += `\n${item.raw}`;
          else rows.push(output = { id: `${run.id}:${entry.offset}:${index}`, kind: "other", text, ok: null, detail: item.raw });
          continue;
        }
        output = null;
        if ("final" in item) {
          // The closing answer often repeats the last message word for word.
          if (!interrupted && item.final !== lastMessage) rows.push({ id: `${run.id}:${entry.offset}:${index}`, kind: "message", text: item.final, ok: null, detail: "" });
          continue;
        }
        if ("result" in item) {
          const call = calls.get(item.result.callId);
          if (call) Object.assign(call, { ok: item.result.ok, detail: item.result.detail });
          continue;
        }
        if (interrupted && item.row.kind === "message") continue;
        const next = { id: `${run.id}:${entry.offset}:${index}`, ...item.row };
        rows.push(next);
        if (next.kind === "message") lastMessage = next.text.trim();
        if (item.callId) calls.set(item.callId, next);
      }
    }
    for (const event of own) {
      if (event.type === "skill.selected") continue;
      const next = eventRow(event, accountLabels);
      if (next) rows.push(next);
    }
  }
  return rows;
}
