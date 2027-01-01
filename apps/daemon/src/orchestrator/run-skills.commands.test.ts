import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildCliSettingsPayload } from "@acp/adapters";
import { loadAcpConfig } from "@acp/core";
import { MAX_PROMPT_CHARS, promptCost, SKILL_BUDGET_LIMIT, skillBudget } from "@acp/shared";
import { saveAttachment } from "../storage/attachments.js";
import { clampCliPrompt } from "./verification-gate.js";
import { cleanup, PREFIX, ref, setup, write } from "./run-skills.test.setup.js";

afterEach(cleanup);

describe("test commands of a run", () => {
  const command = (name: string, ...args: string[]) => ({ command: name, args, timeoutSec: 60 });
  const verify = { build: [command("make")], lint: [command("npm", "run", "lint")],
    test: [command("node", "test.mjs"), command("sh", "-c", "a && b"), command("pytest", "*")] };
  const inspect = buildCliSettingsPayload("claude-code", [], undefined, [], [], undefined, { inspect: true })!
    .permissions as { allow: string[] };

  async function launch(approved: boolean, profile: "quick_fix" | "cross_review" = "quick_fix", { prompt = "do it", script = "" } = {}) {
    const f = setup("claude-code", { script });
    fs.writeFileSync(path.join(f.ws.rootPath, ".acp.yaml"), JSON.stringify({ version: 1, verify }));
    execFileSync("git", ["add", "."], { cwd: f.ws.rootPath });
    execFileSync("git", ["commit", "-m", "config"], { cwd: f.ws.rootPath });
    const ws = f.repo.updateWorkspaceAcpConfig(f.ws.id, loadAcpConfig(f.ws.rootPath), approved)!;
    const { task } = await f.orchestrator.startTask(ws, prompt, { profile });
    return { ...f.launches[0]!, f, task };
  }

  it("lets the agent run approved plain verification commands and inspect the worktree", async () => {
    const { allow, input } = await launch(true);
    expect(allow).toEqual([
      "Bash(make)", "PowerShell(make)", "Bash(npm run lint)", "PowerShell(npm run lint)",
      "Bash(node test.mjs)", "PowerShell(node test.mjs)", ...inspect.allow
    ]);
    expect(input.prompt).toContain("# Commands");
    expect(input.prompt).toContain("- npm run lint");
    expect(input.prompt).toContain("- node test.mjs");
    expect(input.prompt).not.toContain("pytest");
  });

  it.each([
    ["a test script", '{"scripts":{"test":"node test.mjs"}}', ["Bash(npm test)", "PowerShell(npm test)"]],
    ["no test script", '{"scripts":{"build":"tsc"}}', []],
    ["a broken package.json", "{", []]
  ])("allows npm test without .acp.yaml only for %s", async (_, packageJson, expected) => {
    const f = setup();
    fs.writeFileSync(path.join(f.ws.rootPath, "package.json"), packageJson);
    execFileSync("git", ["add", "."], { cwd: f.ws.rootPath });
    execFileSync("git", ["commit", "-m", "package"], { cwd: f.ws.rootPath });
    await f.orchestrator.startTask(f.ws, "do it");
    expect(f.launches[0]!.allow).toEqual([...expected, ...inspect.allow]);
  });

  it("looks for the test script in the branch tasks start from, not in the checkout", async () => {
    const f = setup();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: f.ws.rootPath });
    fs.writeFileSync(path.join(f.ws.rootPath, "package.json"), '{"scripts":{"test":"node test.mjs"}}');
    git("add", ".");
    git("commit", "-m", "package");
    git("checkout", "-b", "other");
    git("rm", "package.json");
    git("commit", "-m", "no package");
    await f.orchestrator.startTask(f.ws, "do it");
    expect(f.launches[0]!.allow).toContain("Bash(npm test)");
  });

  it.each(["antigravity-cli", "claude-code"])("tells only agy to read files without the shell (%s)", async (id) => {
    const f = setup(id);
    await f.orchestrator.startTask(f.ws, "do it");
    expect(f.launches[0]!.input.prompt.includes("not with shell commands")).toBe(id === "antigravity-cli");
  });

  it("keeps the commands in a prompt that is cut", async () => {
    const { input } = await launch(true, "quick_fix", { prompt: "t".repeat(40_000) });
    expect(input.prompt).toContain("prompt truncated");
    expect(input.prompt.endsWith("- node test.mjs")).toBe(true);
    expect(clampCliPrompt(input.prompt)).toBe(input.prompt);
  });

  it("stops allowing a command that has left .acp.yaml since the task started", async () => {
    const { f, task } = await launch(true, "quick_fix", { script: "setInterval(() => {}, 1000)" });
    fs.writeFileSync(path.join(f.ws.rootPath, ".acp.yaml"), JSON.stringify({ version: 1 }));
    await f.orchestrator.steerTask(task.id, "go on");
    expect(f.launches[1]!.allow).toEqual(inspect.allow);
  });

  it.each([["without approval", false, "quick_fix"], ["in a read-only run", true, "cross_review"]] as const)(
    "skips verification commands %s", async (_, approved, profile) => {
      const { allow, input } = await launch(approved, profile);
      expect(allow).toEqual(approved ? [] : inspect.allow);
      expect(input.prompt).not.toContain("# Commands");
    });
});

describe("skills of a run: selection and permissions", () => {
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
    // Each fits alone; together they do not.
    for (const name of ["big", "big2"]) write(path.join(f.global, name), "x".repeat(SKILL_BUDGET_LIMIT / 2));
    const message = "The chosen skills do not fit. Remove one or shorten the task.";
    const options = { skills: [ref("big"), ref("big2")] };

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

  it.each([
    { adapter: "claude-code", second: undefined },
    { adapter: "codex-cli", second: "claude-code" }
  ])("rejects oversized attachments without charging the Claude account (first choice: $adapter)", async ({ adapter, second }) => {
    const f = setup(adapter, { second });
    const claudeAccount = second ? "m2" : "m1";
    f.providerPool.recordWindowUsage(claudeAccount);
    if (second) {
      f.agent.onLaunch = () => { throw Object.assign(new Error("Missing CLI"), { code: "ENOENT", syscall: "spawn" }); };
    }
    write(path.join(f.global, "mine"), "Read the files before editing.");
    const listed = (await f.skills.list(f.ws.id)).skills;
    const attachments = Array.from({ length: 8 }, (_, i) =>
      saveAttachment(f.dataDir, f.ws.id, `note-${i}.txt`, Uint8Array.of(1)).ref
    );
    const text = attachments.join(" ");
    const growth = attachments.reduce((sum, ref) =>
      sum + promptCost(path.join(f.dataDir, "attachments", f.ws.id, ref.slice("@attachment:".length))) - ref.length, 0);
    const used = skillBudget({ profile: "quick_fix", task: text, skills: listed }).used;
    // The expanded text fits with 100 characters free, but the eight --add-dir arguments do not.
    const room = Math.min(SKILL_BUDGET_LIMIT, MAX_PROMPT_CHARS - 100 - growth) - used;
    const task = `${text} ${"t".repeat(room - 1)}`;

    await expect(f.orchestrator.startTask(f.ws, task, { skills: [ref("mine")] })).rejects.toMatchObject({
      code: "BAD_REQUEST", message: expect.stringMatching(/shorten the task/i)
    });
    expect(f.launches).toHaveLength(second ? 1 : 0);
    expect(f.providerPool.getState(claudeAccount)).toMatchObject({ activeRuns: 0, windowCount: 1 });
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
      // As the CLI wants it: Claude Code gets C:\x as //c/x.
      const { deny: rules } = buildCliSettingsPayload(id, [], undefined, [folder])!.permissions as { deny: string[] };
      expect(rules.some((rule) => /^(Edit|write_file)\(.*\/\*\*\)$/.test(rule)), folder).toBe(true);
      expect(deny, folder).toEqual(expect.arrayContaining(rules));
      // A read rule would also win over the folders the run may read.
      const reads = rules.map((rule) => rule.replace(/^Edit/, "Read").replace(/^write_file/, "read_file"));
      expect(deny.filter((rule) => reads.includes(rule)), folder).toEqual([]);
    }
  });
});
