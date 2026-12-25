import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdapter } from "@acp/adapters";
import { ProvidersConfigLoader, WorktreeManager } from "@acp/core";
import { SKILL_BUDGET_LIMIT, TASK_PROFILES, skillBudget, type AdapterContract, type AdapterRunInput, type CreateSpecInput, type SkillScope } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { SkillService } from "../skills/skill-service.js";
import { SpecEngine } from "../spec/spec-engine.js";
import { ProviderPool } from "./provider-pool.js";
import { RunOrchestrator } from "./run-orchestrator.js";
import { VerificationGate } from "./verification-gate.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (cleanups.length) await cleanups.pop()!();
});

interface Launch { input: AdapterRunInput; args: string[]; deny: string[] }

/** The real adapter's command line is recorded; a harmless script runs in its place. */
function recorder(id: string, launches: Launch[], script: string): AdapterContract {
  const real = getAdapter(id);
  const record = (input: AdapterRunInput, args: string[]) => {
    const deny = input.settingsFile ? JSON.parse(fs.readFileSync(input.settingsFile, "utf8")).permissions?.deny ?? [] : [];
    launches.push({ input, args, deny });
    return { command: process.execPath, args: ["-e", script], cwd: input.cwd };
  };
  return Object.assign(Object.create(real) as AdapterContract, {
    buildCommand: (input: AdapterRunInput) => record(input, real.buildCommand(input).args)
  });
}

function write(dir: string, body = "", extra: Record<string, string> = {}): string {
  const name = path.basename(dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: About ${name}\n---\n${body || `Body of ${name}`}\n`);
  for (const [file, text] of Object.entries(extra)) fs.writeFileSync(path.join(dir, file), text);
  return dir;
}

function setup(adapterId = "claude-code", { withSkills = true, script = "", gate = false } = {}) {
  // The machine's own CLI folders must not take part.
  for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR"]) vi.stubEnv(name, undefined);
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-run-skills-")));
  const [home, dataDir, builtin, root] = ["home", "data", "builtin", "repo"].map((name) => path.join(base, name)) as [string, string, string, string];
  for (const dir of [home, dataDir, builtin, root]) fs.mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  fs.writeFileSync(path.join(root, "README.md"), "init\n");
  git("add", ".");
  git("commit", "-m", "init");

  const config = path.join(base, "providers.yaml");
  fs.writeFileSync(config, `version: 1\nmemberships:\n  - { id: m1, adapter: ${adapterId}, label: M1, binary: x, priority: 1, maxConcurrent: 1 }\nerrorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }\n`);
  const db = openDatabase(path.join(dataDir, "acp.sqlite"));
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const loader = new ProvidersConfigLoader(config);
  const providerPool = new ProviderPool(repo, loader);
  const launches: Launch[] = [];
  const resolveAdapter = (id: string) => recorder(id, launches, script);
  const skillsFile = path.join(base, "skills.yaml");
  fs.writeFileSync(skillsFile, "version: 1\nskills:\n  - { id: house, profiles: [quick_fix], keywords: [], instructions: House rules }\nmcpTools: {}\n");
  const skills = new SkillService({ repo, providerPool, dataDir, builtinDir: builtin, home });
  const orchestrator = new RunOrchestrator({
    repo, providerPool, dataDir, resolveAdapter, skillsFile,
    worktreeManager: new WorktreeManager(),
    verificationGate: gate ? new VerificationGate({ providerPool, resolveAdapter }) : undefined,
    skills: withSkills ? skills : undefined
  });
  const ws = repo.createWorkspace({ name: "demo", rootPath: root, mainBranch: "main" });
  cleanups.push(async () => {
    await orchestrator.stopAll();
    db.close();
    loader.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  const settled = (taskId: string) =>
    vi.waitFor(() => expect(["queued", "running", "verifying"]).not.toContain(repo.getTask(taskId)!.status), { timeout: 20_000 });
  return { home, dataDir, builtin, repo, providerPool, skills, orchestrator, ws, launches, resolveAdapter, settled,
    global: path.join(dataDir, "skills") };
}

const ref = (name: string, scope: SkillScope = "global") => ({ scope, name });
const PREFIX = TASK_PROFILES.quick_fix.promptPrefix;

describe("skills of a run", () => {
  it("puts chosen skills in full before the catalog", async () => {
    const f = setup();
    write(path.join(f.global, "mine"));
    write(path.join(f.builtin, "other"));

    const { task, run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });

    const { prompt } = f.launches[0]!.input;
    const order = [`${PREFIX}do it`, "# Selected skills", "Body of mine", "# Available skills", "- other: About other", "# Skills\nHouse rules"].map((part) => prompt.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // It is there in full, so it is not offered again.
    expect(prompt).not.toContain("- mine:");

    const saved = f.repo.skills.listRunSkills(run.id);
    expect(saved).toMatchObject([{ ...ref("mine"), selected: true }, { ...ref("other", "builtin"), selected: false }]);
    expect(f.repo.skills.listTaskSkills(task.id)).toEqual([{ ...ref("mine"), hash: saved[0]!.hash }]);
    const events = f.repo.listEventsByTask(task.id).filter((e) => e.type === "skill.selected");
    expect(events).toMatchObject([{ runId: run.id, payload: { name: "mine" } }]);
  });

  it("lists only names and descriptions of the others", async () => {
    const f = setup();
    write(path.join(f.global, "one"), "SECRET SAUCE");
    const { task, run } = await f.orchestrator.startTask(f.ws, "do it");
    const { prompt } = f.launches[0]!.input;
    expect(prompt).toContain("- one: About one");
    expect(prompt).not.toContain("SECRET SAUCE");
    expect(prompt).not.toContain("# Selected skills");
    expect(f.repo.skills.listRunSkills(run.id)).toMatchObject([{ name: "one", selected: false }]);
    expect(f.repo.skills.listTaskSkills(task.id)).toEqual([]);
    expect(f.repo.listEventsByTask(task.id).some((e) => e.type === "skill.selected")).toBe(false);
  });

  it("refuses to start when the chosen skills do not fit", async () => {
    const f = setup();
    write(path.join(f.global, "big"), "x".repeat(SKILL_BUDGET_LIMIT));
    const message = "The chosen skills do not fit. Remove one or shorten the task.";
    const options = { skills: [ref("big")] };

    await expect(f.orchestrator.startTask(f.ws, "do it", options)).rejects.toMatchObject({ code: "BAD_REQUEST", message });
    await expect(f.orchestrator.startTask(f.ws, "do it", { skills: [ref("gone")] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const preview = await f.orchestrator.previewDryRun(f.ws, { prompt: "do it", ...options });
    expect(preview.warnings).toContain(`The task will not start. ${message}`);
    expect(f.providerPool.listStates()[0]!.activeRuns).toBe(0);

    // Also when every account is busy: it must not wait only to fail later.
    f.providerPool.acquireSlot("m1");
    await expect(f.orchestrator.startOrQueue(f.ws, "do it", options)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(f.repo.listTasks()).toEqual([]);
    expect(f.launches).toEqual([]);
  });

  it("accepts exactly what the composer counts as fitting", async () => {
    const f = setup();
    write(path.join(f.global, "mine"), 'a "quoted" body', { "notes.md": "n" });
    const listed = (await f.skills.list(f.ws.id)).skills;
    const used = skillBudget({ profile: "quick_fix", task: "", skills: listed }).used;
    const task = "t".repeat(SKILL_BUDGET_LIMIT - used);
    expect(skillBudget({ profile: "quick_fix", task, skills: listed }).over).toBe(false);

    await expect(f.orchestrator.startTask(f.ws, `${task}t`, { skills: [ref("mine")] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await f.orchestrator.startTask(f.ws, task, { skills: [ref("mine")] });

    const { prompt } = f.launches[0]!.input;
    expect(prompt).toContain('a "quoted" body');
    expect(prompt).toContain("notes.md\nRead one with get_skill_file");
  });

  it.each(["claude-code", "antigravity-cli"])("gives no CLI write access to skill folders (%s)", async (id) => {
    const f = setup(id);
    const dotfiles = write(path.join(f.home, "dotfiles", "linked"));
    const cliRoot = path.join(f.home, ".agents", "skills");
    fs.mkdirSync(cliRoot, { recursive: true });
    fs.symlinkSync(dotfiles, path.join(cliRoot, "linked"), process.platform === "win32" ? "junction" : "dir");

    await f.orchestrator.startTask(f.ws, "do it");

    const { deny } = f.launches[0]!;
    const folders = [f.global, path.join(f.dataDir, "skill-snapshots"), path.join(f.dataDir, "skills-backup"), f.builtin, cliRoot,
      path.join(f.home, ".claude", "skills"), path.join(f.home, ".codex", "skills"), path.join(f.home, ".gemini", "skills"), dotfiles];
    for (const folder of folders) {
      const about = deny.filter((rule) => rule.replaceAll("\\", "/").includes(`${folder.replaceAll("\\", "/")}/**`));
      expect(about, folder).not.toEqual([]);
      expect(about.every((rule) => /^(Edit|Write|write_file)\(/.test(rule)), folder).toBe(true);
      // A read rule would also win over the folders the run may read.
      expect(deny.filter((rule) => /^(Read|read_file)\(/.test(rule) && rule.includes(folder))).toEqual([]);
    }
  });

  it.each(["claude-code", "antigravity-cli"])("gives claude and agy only this run's snapshot folders (%s)", async (id) => {
    const f = setup(id);
    write(path.join(f.global, "mine"));
    write(path.join(f.global, "other"));
    write(path.join(f.global, "off"));
    await f.skills.resolve([ref("off")], f.ws);
    f.skills.setEnabled(ref("off"), null, false);

    const { run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });

    const { args } = f.launches[0]!;
    const added = args.filter((_, i) => args[i - 1] === "--add-dir");
    const root = path.join(f.dataDir, "skill-snapshots");
    expect(fs.readdirSync(root)).toHaveLength(3);
    expect(added).toEqual(f.repo.skills.listRunSkills(run.id).map((s) => path.join(root, s.hash)));
    expect(added).toHaveLength(2);
  });

  it("keeps the skill folders from filling the command line", async () => {
    const f = setup();
    for (let i = 0; i < 80; i++) write(path.join(f.global, `s-${i}`));
    write(path.join(f.global, "zz-chosen"));
    const { run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("zz-chosen")] });
    const { addDirs } = f.launches[0]!.input;
    const saved = f.repo.skills.listRunSkills(run.id);
    expect(saved).toHaveLength(81);
    expect(addDirs!.join(" ").length).toBeLessThan(6_000);
    expect(path.basename(addDirs![0]!)).toBe(saved[0]!.hash);
    expect(saved[0]!.name).toBe("zz-chosen");
  }, 30_000);

  it("a task without skills has the same prompt as before apart from the catalog", async () => {
    const before = setup("claude-code", { withSkills: false });
    const after = setup();
    const empty = setup();
    write(path.join(after.global, "one"));
    for (const f of [before, after, empty]) await f.orchestrator.startTask(f.ws, "do it");
    const [old, now, none] = [before, after, empty].map((f) => f.launches[0]!.input) as [AdapterRunInput, AdapterRunInput, AdapterRunInput];
    expect(old.prompt).toBe(`${PREFIX}do it\n\n# Skills\nHouse rules`);
    expect(none.prompt).toBe(old.prompt);
    expect(now.prompt).toContain("# Available skills");
    expect(now.prompt.replace(/# Available skills[^]*?\n\n(?=# Skills)/, "")).toBe(old.prompt);
    expect(old.addDirs).toBeUndefined();
  });

  it("starts without a catalog when the skills cannot be listed", async () => {
    const f = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(f.skills, "catalogFor").mockRejectedValue(new Error("EIO"));
    const { task } = await f.orchestrator.startTask(f.ws, "do it");
    expect(f.launches[0]!.input.prompt).not.toContain("# Available skills");
    expect(f.repo.listEventsByTask(task.id).find((e) => e.type === "task.warning")?.payload.summary).toContain("could not be listed");
  });

  it("reviewer and spec passes get no catalog", async () => {
    const f = setup("claude-code", { gate: true, script: "require('fs').writeFileSync('new.txt', 'x')" });
    write(path.join(f.global, "one"));
    const { task } = await f.orchestrator.startTask(f.ws, "do it");
    await f.settled(task.id);
    expect(f.launches).toHaveLength(2);
    expect(f.launches[0]!.input.prompt).toContain("# Available skills");
    expect(f.launches[1]!.input.prompt).toContain("read-only independent auditor");

    const spec = new SpecEngine({ repo: f.repo, providerPool: f.providerPool, dataDir: f.dataDir, resolveAdapter: f.resolveAdapter });
    cleanups.push(() => spec.stop());
    spec.start(f.ws, { request: "Plan a thing" } as CreateSpecInput);
    await vi.waitFor(() => expect(f.launches).toHaveLength(3), { timeout: 20_000 });
    for (const { input } of f.launches.slice(1)) {
      expect(input.prompt).not.toContain("Available skills");
      expect(input.addDirs).toBeUndefined();
    }
  });
});
