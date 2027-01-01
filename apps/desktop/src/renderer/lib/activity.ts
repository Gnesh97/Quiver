import { parseActivityLine, type ActivityKind, type Event, type ParsedLine, type TaskRun } from "@acp/shared";
import { handoffText } from "./copy";
import type { LogLine } from "./log-merge";

export type { ActivityKind } from "@acp/shared";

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

const str = (value: unknown): string => typeof value === "string" ? value : "";

// Log entries keep their identity between updates, so a line is read once.
const cache = new WeakMap<LogLine, ParsedLine[]>();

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
  if (event.type === "run.denied") return { id, kind: "error", text: `Blocked: ${str(event.payload.summary)}`, ok: false, detail: "" };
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
      if (!parsed) {
        const stream = entry.stream === "stderr" ? "stderr" : "stdout";
        cache.set(entry, parsed = parseActivityLine(entry.line, stream));
      }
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
