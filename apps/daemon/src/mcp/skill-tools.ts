import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readSkillDir, resolveInside, scrubSecretsAndPii, type SkillPackage } from "@acp/core";
import {
  SendChatMessageInputSchema,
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

/** What the CLI asked a tool to do. Its own words and a tool's output are not a read. */
function toolInputs(data: Json): unknown[] {
  const content = object(data.message).content;
  const calls = Array.isArray(content) ? content.map(object).filter((block) => block.type === "tool_use") : [];
  const item = object(data.item);
  const step = object(object(data.step_update).tool_info);
  return [...calls.map((call) => call.input), item.command, item.arguments, step.parameters];
}

/** The skills of the run whose frozen folder a CLI event opens by path. */
export function skillsReadByEvent(event: Pick<ParsedAdapterEvent, "data">, skills: Pick<RunSkill, "name" | "hash">[]): string[] {
  // Separators may be `/`, `\` or, after JSON.stringify, `\\`.
  const inputs = JSON.stringify(toolInputs(event.data));
  if (!inputs.includes("skill-snapshots")) return [];
  return skills
    .filter(({ hash }) => new RegExp(`skill-snapshots[\\\\/]+${hash}(?![0-9a-f])`, "i").test(inputs))
    .map(({ name }) => name);
}

/** For a CLI: C0 controls go first, as one inside a secret would hide it from the scrub. */
const scrub = (text: string): string => scrubSecretsAndPii(text.replace(/[\u0000-\u0008\u000b-\u001f]/g, "")).text;

const jsonResult = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

/** The frozen copy of one skill of this run, checked against the hash the run holds. */
async function openSkill(deps: SkillUseDeps & { dataDir: string }, runId: string, name: string): Promise<{ dir: string; pkg: SkillPackage }> {
  const skill = deps.repo.skills.listRunSkills(runId).find((s) => s.name === name);
  if (!skill) throw new Error(`The skill ${name} is not available in this run`);
  const root = path.join(deps.dataDir, "skill-snapshots");
  const dir = resolveInside(root, skill.hash);
  const real = fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory();
  const pkg = real ? await readSkillDir(dir).catch(() => null) : null;
  if (pkg?.hash !== skill.hash) throw new Error(`The saved copy of ${name} is missing or was changed`);
  return { dir, pkg };
}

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
      inputSchema: { name: SkillNameSchema, relativePath: SendChatMessageInputSchema.shape.content },
      annotations: READ_ONLY
    },
    async ({ name, relativePath }) => {
      const { dir, pkg } = await openSkill(deps, runId, name);
      const file = resolveInside(dir, relativePath);
      // The package limits already hold every file to 256 KB.
      if (!pkg.files.some((f) => f.path === relativePath)) throw new Error("No such file in this skill");
      const bytes = await fs.promises.readFile(file);
      if (bytes.includes(0)) throw new Error("This file is not text");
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
