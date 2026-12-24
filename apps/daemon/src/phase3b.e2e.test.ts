import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isProcessAlive } from "@acp/core";
import type { AdapterContract, AdapterRunInput, Artifact, SpecPayload, Task } from "@acp/shared";
import { startDaemon } from "./index.js";

/**
 * Phase 3B definition of done, on the daemon exactly as `startDaemon` wires it and over its real HTTP port.
 * Only the adapters are fake: every "CLI" is a node script, so no LLM is ever called.
 */
const fake = vi.hoisted(() => ({ adapter: undefined as unknown }));
vi.mock("@acp/adapters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@acp/adapters")>()),
  getAdapter: () => fake.adapter
}));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  vi.restoreAllMocks();
});

const NAMES = ["alpha", "beta"] as const;
const draft = { summary: "two files", design: "one file each", acceptanceCriteria: ["both files exist"], affectedModules: ["feature"] };
const review = {
  edgeCases: [], costRisks: [], finalSpec: "Add one file per feature.",
  assumptions: [{ id: "a1", kind: "objection", statement: "which format?", severity: "high", redFlag: true, rationale: "unstated" }],
  tasks: NAMES.map((name) => ({ key: name, title: name, prompt: `BUILD-${name}`, files: [`feature/${name}.txt`], dependsOn: [] }))
};

async function startStack() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-e2e-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(dir, "repo");
  const dataDir = path.join(dir, "data");
  const releaseFile = path.join(dir, "release");
  const verifyLog = path.join(dir, "verify.log");
  const pidFile = (name: string) => path.join(dir, `pid-${name}`);
  fs.mkdirSync(path.join(root, "feature"), { recursive: true });

  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main");
  for (const [key, value] of [["user.email", "t@example.com"], ["user.name", "T"], ["core.autocrlf", "false"]]) git("config", key!, value!);
  // Fails on any malformed feature file and records which files each tested tree held.
  fs.writeFileSync(path.join(root, "verify.cjs"), `const fs = require("fs");
const files = fs.readdirSync("feature").filter((f) => f.endsWith(".txt")).sort();
for (const f of files) if (fs.readFileSync("feature/" + f, "utf8") !== "ok " + f) process.exit(1);
fs.appendFileSync(${JSON.stringify(verifyLog)}, files.join(",") + "\\n");
`);
  fs.writeFileSync(path.join(root, "feature", ".keep"), "");
  fs.writeFileSync(path.join(root, ".acp.yaml"),
    JSON.stringify({ version: 1, verify: { test: [{ command: process.execPath, args: ["verify.cjs"] }] } }));
  git("add", ".");
  git("commit", "-m", "init");

  const node = (script: string, cwd: string) => ({ command: process.execPath, args: ["-e", script], cwd });
  const print = (value: unknown, cwd: string) => node(`process.stdout.write(${JSON.stringify(JSON.stringify(value))})`, cwd);
  // Writes its file, then stays alive until released. Alpha commits itself; beta leaves that to the merge queue.
  const worker = (name: string, cwd: string) => node(`const fs = require("fs");
    fs.writeFileSync("feature/${name}.txt", "ok ${name}.txt");
    if (${name === "alpha"}) for (const args of [["add", "feature"], ["commit", "-m", "alpha by worker"]]) require("child_process").execFileSync("git", args);
    fs.writeFileSync(${JSON.stringify(`${pidFile(name)}.tmp`)}, String(process.pid));
    fs.renameSync(${JSON.stringify(`${pidFile(name)}.tmp`)}, ${JSON.stringify(pidFile(name))});
    setTimeout(() => process.exit(1), 120_000);
    setInterval(() => fs.existsSync(${JSON.stringify(releaseFile)}) && process.exit(0), 20);`, cwd);
  fake.adapter = {
    healthCheck: async () => ({ ok: true, version: null, error: null }),
    id: "codex-cli", binary: "fake-cli",
    capabilities: { supportsJsonStream: false, supportsMidFlightSteering: false, supportsSessionResume: false,
      supportsMcpInjection: false, supportsEffortFlag: false, supportsApprovalHook: false },
    buildCommand: ({ cwd, prompt }: AdapterRunInput) => {
      // Order matters: the audit prompt quotes the task prompt.
      if (prompt.startsWith("You are the architect")) return print(draft, cwd);
      if (prompt.startsWith("You are the skeptic")) return print(review, cwd);
      if (prompt.startsWith("Review this worktree diff")) return print({ summary: "clean", findings: [] }, cwd);
      const name = NAMES.find((n) => prompt.includes(`BUILD-${n}`));
      return name ? worker(name, cwd) : node("process.exit(1)", cwd);
    },
    classifyError: (text: string) => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: text }),
    parseLine: (line: string) => ({ type: "run.output", summary: line, data: {}, highSignal: false })
  } as unknown as AdapterContract;

  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const signals = ["SIGINT", "SIGTERM"] as const;
  const before = signals.map((signal) => process.listeners(signal));
  const daemon = await startDaemon({ dataDir, port: 0 });
  cleanups.push(async () => {
    // The production shutdown, called directly so the test runner's own handlers stay out of it.
    (process.listeners("SIGTERM").at(-1) as () => void)();
    await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 40_000 });
    signals.forEach((signal, i) => {
      for (const listener of process.listeners(signal)) {
        if (!before[i]!.includes(listener)) process.removeListener(signal, listener);
      }
    });
  });

  const api = async <T>(method: "GET" | "POST", url: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${daemon.port}${url}`, {
      method,
      headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const waitFor = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 50 });

  return { api, waitFor, git, root, releaseFile, verifyLog, pidFile };
}

describe("Phase 3B definition of done", () => {
  it("runs a spec's two tasks in parallel and lands both on a passing main", { timeout: 120_000 }, async () => {
    const { api, waitFor, git, root, releaseFile, verifyLog, pidFile } = await startStack();

    const workspace = await api<{ id: string }>("POST", "/api/workspaces", { name: "e2e", rootPath: root, allowBootstrapCommands: true });
    expect(workspace.status).toBe(201);

    const created = await api<{ spec: Artifact }>("POST", `/api/workspaces/${workspace.body.id}/specs`, { request: "add two features" });
    expect(created.status).toBe(202);
    const specId = created.body.spec.id;
    await waitFor(async () => {
      const { body } = await api<{ specs: Artifact[] }>("GET", `/api/workspaces/${workspace.body.id}/specs`);
      expect((body.specs[0]!.payload as SpecPayload)).toMatchObject({ status: "awaiting_approval", error: null });
    });

    expect((await api("POST", `/api/specs/${specId}/approve`, { resolutions: {} })).status).toBe(409);
    const approved = await api<{ spec: Artifact }>("POST", `/api/specs/${specId}/approve`, { resolutions: { a1: "plain text" } });
    expect(approved.status).toBe(200);
    const { taskIds } = approved.body.spec.payload as SpecPayload;
    const ids = NAMES.map((name) => taskIds[name]!);
    const tasks = async () => {
      const { body } = await api<{ tasks: Task[] }>("GET", "/api/tasks");
      return ids.map((id) => body.tasks.find((t) => t.id === id)!);
    };

    // DoD 1: both agents are alive at the same moment, each in its own worktree.
    const running = await waitFor(async () => {
      for (const name of NAMES) expect(fs.existsSync(pidFile(name))).toBe(true);
      const both = await tasks();
      expect(both.map((t) => t.status)).toEqual(["running", "running"]);
      return both;
    });
    for (const name of NAMES) expect(isProcessAlive(Number(fs.readFileSync(pidFile(name), "utf8")))).toBe(true);
    const [alpha, beta] = running.map((t) => t.worktreePath!);
    expect(path.resolve(alpha!)).not.toBe(path.resolve(beta!));
    for (const worktree of [alpha!, beta!]) expect(path.resolve(worktree)).not.toBe(path.resolve(root));
    expect(fs.readdirSync(path.join(alpha!, "feature")).sort()).toEqual([".keep", "alpha.txt"]);
    expect(fs.readdirSync(path.join(beta!, "feature")).sort()).toEqual([".keep", "beta.txt"]);
    const alphaCommit = git("rev-parse", running[0]!.branchName!);
    const before = git("rev-parse", "main");
    expect(alphaCommit).not.toBe(before);

    fs.writeFileSync(releaseFile, "");
    await waitFor(async () => expect((await tasks()).map((t) => t.status)).toEqual(["ready_to_merge", "ready_to_merge"]));
    expect(git("rev-parse", "main")).toBe(before);

    // DoD 2: both merge, one after the other, and main still passes.
    fs.rmSync(verifyLog);
    for (const id of ids) expect((await api("POST", `/api/tasks/${id}/enqueue-merge`)).status).toBe(202);
    await waitFor(async () => expect((await tasks()).map((t) => t.status)).toEqual(["done", "done"]));

    // The second merge was verified on a tree that already held the first one's file.
    expect(fs.readFileSync(verifyLog, "utf8").trim().split("\n")).toEqual(["alpha.txt", "alpha.txt,beta.txt"]);
    const log = git("log", "main", "--format=%H %B");
    expect(log).toContain(alphaCommit);
    expect(log).toContain(`Task: ${ids[1]}`);
    expect(git("ls-tree", "--name-only", "main", "feature/").split("\n"))
      .toEqual(["feature/.keep", "feature/alpha.txt", "feature/beta.txt"]);
    // The user's checkout followed main, and main's tree passes the verify command.
    expect(git("status", "--porcelain")).toBe("");
    expect(git("symbolic-ref", "--short", "HEAD")).toBe("main");
    execFileSync(process.execPath, ["verify.cjs"], { cwd: root });
  });
});
