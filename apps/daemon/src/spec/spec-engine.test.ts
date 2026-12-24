import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AdapterContract, AdapterRunInput, ProviderMembershipConfig, Workspace, WsServerMessage } from "@acp/shared";
import type { ProvidersConfigLoader } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { ProviderPool } from "../orchestrator/provider-pool.js";
import { SpecEngine } from "./spec-engine.js";

const SECRET = "sk-1234567890abcdef123456";
const draft = { summary: "export", design: `use ${SECRET}`, acceptanceCriteria: ["works"], affectedModules: ["app"] };
const task = (key: string, dependsOn: string[] = []) => ({ key, title: key, prompt: `do ${key}`, files: [`src/${key}.ts`], dependsOn });
const review = {
  edgeCases: [], costRisks: [], finalSpec: "final",
  assumptions: [{ id: "a1", kind: "objection", statement: "format?", severity: "high" }],
  tasks: [task("one"), task("two", ["one"])]
};
const fenced = (value: unknown) => `Here:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

let dir: string;
let db: ReturnType<typeof openDatabase>;
let repo: DaemonRepository;
let workspace: Workspace;
let pool: ProviderPool;
let calls: AdapterRunInput[];
let broadcasts: WsServerMessage[];
let replies: string[];
let exitCode: number;

const member = (id: string, priority: number): ProviderMembershipConfig => ({
  id, adapter: "fake", label: id, binary: process.execPath, priority, concurrencyLimit: 1, windowLimit: 100, windowDurationSec: 60, enabled: true
});

const fake = {
  id: "fake", binary: "fake-cli",
  buildCommand: (input: AdapterRunInput) => {
    calls.push(input);
    const reply = replies[calls.length - 1] ?? "no reply";
    return { command: process.execPath, args: ["-e", `process.stdout.write(${JSON.stringify(reply)});process.exitCode=${exitCode}`], cwd: input.cwd };
  },
  parseLine: (line: string) => ({ type: "run.output", summary: line, data: {}, highSignal: false })
} as unknown as AdapterContract;

function engineWith(memberships: ProviderMembershipConfig[]) {
  const loader = { getConfig: () => ({ memberships }), getMembership: (id: string) => memberships.find((m) => m.id === id) };
  pool = new ProviderPool(repo, loader as unknown as ProvidersConfigLoader);
  return new SpecEngine({ repo, providerPool: pool, resolveAdapter: () => fake, onBroadcast: (msg) => broadcasts.push(msg) });
}

async function run(engine: SpecEngine) {
  const spec = engine.start(workspace, { request: "add export" });
  expect(spec.payload.status).toBe("running");
  await engine.whenSettled(spec.id);
  return { spec, payload: repo.getArtifact(spec.id)!.payload };
}

const slots = () => pool.listStates().map((s) => s.activeRuns);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-spec-"));
  db = openDatabase(path.join(dir, "acp.sqlite"));
  runMigrations(db);
  repo = new DaemonRepository(db);
  workspace = repo.createWorkspace({ name: "w", rootPath: dir });
  calls = [];
  broadcasts = [];
  replies = [fenced(draft), fenced(review)];
  exitCode = 0;
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe("SpecEngine", () => {
  it("locks approval until every red flag is resolved", async () => {
    const engine = engineWith([member("m1", 1), member("m2", 2)]);
    const { spec, payload } = await run(engine);
    expect(payload.status).toBe("awaiting_approval");
    expect(() => engine.approve(spec.id, { resolutions: {} })).toThrow(/red flag/i);
    expect(() => engine.approve(spec.id, { resolutions: { a1: "  " } })).toThrow(/red flag/i);
    expect(engine.approve(spec.id, { resolutions: { a1: "CSV only" } }).payload.status).toBe("approved");
    expect(() => engine.approve(spec.id, { resolutions: { a1: "x" } })).toThrow(/awaiting approval/i);
    expect(() => engine.approve("art_missing", { resolutions: {} })).toThrow(/not found/i);
    expect(broadcasts.map((m) => m.kind)).toContain("artifact.updated");
  });

  it("uses two memberships read-only and masks secrets", async () => {
    const { payload } = await run(engineWith([member("m1", 1), member("m2", 2)]));
    expect(payload).toMatchObject({ architectMembershipId: "m1", skepticMembershipId: "m2", sameMembershipFallback: false, error: null });
    expect((payload.plan as { nodes: unknown[] }).nodes).toHaveLength(2);
    expect(calls.map((c) => [c.readOnly, c.cwd])).toEqual([[true, dir], [true, dir]]);
    expect(calls[1]!.prompt).toContain("add export");
    expect(calls[1]!.prompt).toMatch(/never globs/i);
    expect(JSON.stringify(payload)).not.toContain(SECRET);
    expect(calls[1]!.prompt).not.toContain(SECRET);
    expect(slots()).toEqual([0, 0]);
  });

  it("falls back to the architect membership when it is the only one", async () => {
    const { payload } = await run(engineWith([member("m1", 1)]));
    expect(payload).toMatchObject({ status: "awaiting_approval", skepticMembershipId: "m1", sameMembershipFallback: true });
  });

  it.each([
    ["prose-only output", ["I would rather chat."], 0],
    ["a cyclic task list", [fenced(draft), fenced({ ...review, tasks: [task("one", ["two"]), task("two", ["one"])] })], 0],
    ["a failing CLI", [`boom ${SECRET}`], 1]
  ])("fails on %s and releases slots", async (_name, output, code) => {
    replies = output;
    exitCode = code;
    const { payload } = await run(engineWith([member("m1", 1), member("m2", 2)]));
    expect(payload).toMatchObject({ status: "failed", plan: null });
    expect(payload.error).toBeTruthy();
    expect(JSON.stringify(payload)).not.toContain(SECRET);
    expect(slots()).toEqual([0, 0]);
  });

  it("fails when no membership is eligible", async () => {
    const { payload } = await run(engineWith([]));
    expect(payload).toMatchObject({ status: "failed", error: expect.stringMatching(/membership/i) });
  });
});
