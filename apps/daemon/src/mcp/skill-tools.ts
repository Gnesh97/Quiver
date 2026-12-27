import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadSkillDir, resolveInside, scrubSecretsAndPii } from "@acp/core";
import {
  SkillFilePathSchema,
  SkillNameSchema,
  type ParsedAdapterEvent,
  type SkillEventPayload,
  type WsServerMessage
} from "@acp/shared";
import type { DaemonRepository } from "../db/repository.js";
import type { RunSkill } from "../db/skill-db.js";

export interface SkillUseDeps {
  repo: DaemonRepository;
  onBroadcast: (msg: WsServerMessage) => void;
}

/** Records `skill.used`, once per skill and run, whichever way the CLI read it. */
export function recordSkillUse({ repo, onBroadcast }: SkillUseDeps, runId: string, name: string): void {
  const run = repo.getTaskRun(runId);
  if (!run) return;
  const known = repo.listEventsByTask(run.taskId)
    .some((event) => event.type === "skill.used" && event.runId === runId && event.payload.name === name);
  if (known) return;
  const payload: SkillEventPayload = { name };
  const event = repo.appendEvent({ taskId: run.taskId, runId, type: "skill.used", payload: { ...payload }, logOffset: null });
  onBroadcast({ kind: "event", event });
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (typeof value === "object" && value !== null ? (value as Json) : {});

/** Tools that change files. The paths in what they write were not opened. */
const WRITES = /write|edit|replace/i;
/** Free text in a call, such as a note to save or the prompt of a helper. */
const FREE_TEXT = /content|prompt/i;

/** What the CLI asked a tool to do. Its own words and a tool's output are not a read. */
function toolInputs(data: Json): unknown[] {
  const content = object(data.message).content;
  const calls = Array.isArray(content) ? content.map(object).filter((block) => block.type === "tool_use") : [];
  const item = object(data.item);
  const step = object(data.step_update);
  const info = object(step.tool_info);
  return [
    ...calls.map((call) => ({ tool: call.name, input: call.input })),
    { tool: item.tool, input: [item.command, item.arguments] },
    { tool: step.tool_name ?? info.name, input: info.parameters }
  ].filter(({ tool }) => !WRITES.test(String(tool))).map(({ input }) => input);
}

/** The skills of the run whose frozen folder a CLI event opens by path. */
export function skillsReadByEvent(event: Pick<ParsedAdapterEvent, "data">, skills: Pick<RunSkill, "name" | "hash">[]): string[] {
  // Separators may be `/`, `\` or, after JSON.stringify, `\\`.
  const inputs = JSON.stringify(toolInputs(event.data), (key, value: unknown) => (FREE_TEXT.test(key) ? undefined : value));
  if (!inputs.includes("skill-snapshots")) return [];
  return skills
    .filter(({ hash }) => new RegExp(`skill-snapshots[\\\\/]+${hash}(?![0-9a-f])`, "i").test(inputs))
    .map(({ name }) => name);
}

/** For a CLI: C0 controls go first, as one inside a secret would hide it from the scrub. */
const scrub = (text: string): string => scrubSecretsAndPii(text.replace(/[\u0000-\u0008\u000b-\u001f]/g, "")).text;

const jsonResult = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

/** The frozen copy of one skill of this run, checked against the hash the run holds. */
async function openSkill(deps: SkillUseDeps & { dataDir: string }, runId: string, name: string) {
  const skill = deps.repo.skills.listRunSkills(runId).find((s) => s.name === name);
  if (!skill) throw new Error(`The skill ${name} is not available in this run`);
  const root = path.join(deps.dataDir, "skill-snapshots");
  const dir = resolveInside(root, skill.hash);
  const real = fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory();
  const loaded = real ? await loadSkillDir(dir).catch(() => null) : null;
  if (loaded?.pkg.hash !== skill.hash) throw new Error(`The saved copy of ${name} is missing or was changed`);
  return { dir, ...loaded };
}

/** More than this would fill the agent's context in one call. */
const MAX_TEXT_BYTES = 256 * 1024;

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };

export function registerSkillTools(server: McpServer, deps: SkillUseDeps & { dataDir: string }, runId: string): void {
  server.registerTool(
    "get_skill",
    {
      title: "Read Skill",
      description: "Read the instructions of a skill listed for this run, before doing work it describes.",
      inputSchema: { name: SkillNameSchema },
      annotations: READ_ONLY
    },
    async ({ name }) => {
      const { pkg } = await openSkill(deps, runId, name);
      recordSkillUse(deps, runId, name);
      // A masked path could not be read, so a file whose name holds a secret is not offered.
      const files = pkg.files.map((file) => file.path).filter((file) => file !== "SKILL.md" && scrub(file) === file);
      return jsonResult({ name, instructions: scrub(pkg.body), files });
    }
  );

  server.registerTool(
    "get_skill_file",
    {
      title: "Read Skill File",
      description: "Read one text file of a skill listed for this run.",
      inputSchema: { name: SkillNameSchema, relativePath: SkillFilePathSchema },
      annotations: READ_ONLY
    },
    async ({ name, relativePath }) => {
      const { dir, contents } = await openSkill(deps, runId, name);
      try {
        resolveInside(dir, relativePath);
      } catch (err: unknown) {
        // It quotes the path.
        throw new Error(scrub(err instanceof Error ? err.message : String(err)));
      }
      // The bytes that were hashed: the file could have changed since.
      const bytes = contents.get(relativePath);
      if (!bytes) throw new Error("No such file in this skill");
      if (bytes.includes(0)) throw new Error("This file is not text");
      if (bytes.length > MAX_TEXT_BYTES) {
        throw new Error(`This file is too large to return at once. Read it in parts at ${path.join(dir, ...relativePath.split("/"))} (read only).`);
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error("This file is not text");
      }
      recordSkillUse(deps, runId, name);
      return jsonResult({ content: scrub(text) });
    }
  );
}
