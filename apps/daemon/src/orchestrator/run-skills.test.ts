import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterRunInput, CreateSpecInput, SkillScope } from "@acp/shared";
import type { FrozenSkill } from "../skills/skill-service.js";
import { SpecEngine } from "../spec/spec-engine.js";
import { skillDirs } from "./run-orchestrator.js";
import { clampCliPrompt } from "./verification-gate.js";
import {
  added, CHOSEN, cleanup, cleanups, DIFF, drop, edit, PREFIX, RATE_LIMITED, ref, setup, warnings, write
} from "./run-skills.test.setup.js";

afterEach(cleanup);

describe("skills of a run", () => {
  it.each(["claude-code", "antigravity-cli"])("gives claude and agy only this run's snapshot folders (%s)", async (id) => {
    const f = setup(id);
    write(path.join(f.global, "mine"));
    write(path.join(f.global, "other"));
    write(path.join(f.global, "off"));
    await f.skills.resolve([ref("off")], f.ws);
    f.skills.setEnabled(ref("off"), null, false);

    const { run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });

    const { args } = f.launches[0]!;
    const addedDirs = args.filter((_, i) => args[i - 1] === "--add-dir");
    const root = path.join(f.dataDir, "skill-snapshots");
    expect(fs.readdirSync(root)).toHaveLength(3);
    expect(addedDirs).toEqual(f.repo.skills.listRunSkills(run.id).map((s) => path.join(root, s.hash)));
    expect(addedDirs).toHaveLength(2);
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

  it("gives up the folders of the least important skills first", () => {
    const skill = (name: string, scope: SkillScope): FrozenSkill =>
      ({ name, scope, hash: name, dir: `/${name}/${"d".repeat(1_900)}`, body: "", files: [], cost: 0 });
    const dirs = skillDirs([skill("chosen", "builtin")], [skill("a", "builtin"), skill("b", "cli"), skill("c", "global"), skill("d", "project")]);
    expect(dirs.map((dir) => dir.split("/")[1])).toEqual(["chosen", "d", "c"]);
  });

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

describe("skills of a continued task: failover and rewind", () => {
  it("passes chosen skills on to the new CLI of a failover", async () => {
    const f = setup("claude-code", { second: "codex-cli", scripts: [RATE_LIMITED] });
    write(path.join(f.global, "mine"));
    write(path.join(f.global, "other"));
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);

    const { prompt } = f.launches[1]!.input;
    const order = ["do it", CHOSEN, "Body of mine", "# Available skills", "- other: About other", "House rules", DIFF].map((part) => prompt.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(prompt).not.toContain("- mine:");
    const run = f.repo.listTaskRuns(task.id)[1]!;
    expect(f.repo.skills.listRunSkills(run.id)).toMatchObject([{ name: "mine", selected: true }, { name: "other", selected: false }]);
    expect(added(f, task.id)).toEqual(["mine"]);
  });

  it.each([["edited", edit], ["deleted", drop]])("uses the frozen text after the skill was %s", async (_how, change) => {
    const f = setup("claude-code", { second: "codex-cli", scripts: [RATE_LIMITED] });
    const dir = write(path.join(f.global, "mine"));
    f.agent.onLaunch = () => { if (f.launches.length === 1) change(dir); };
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    expect(f.launches[1]!.input.prompt).toContain("Body of mine");
    expect(f.launches[1]!.input.prompt).not.toContain("EDITED BODY");
    expect(warnings(f, task.id)).toEqual([]);
  });

  it.each([true, false])("never uses a frozen copy that was changed (original still there: %s)", async (original) => {
    const f = setup("claude-code", { second: "codex-cli", scripts: [RATE_LIMITED] });
    const dir = write(path.join(f.global, "mine"));
    f.agent.onLaunch = ({ input }) => {
      if (f.launches.length > 1) return;
      if (!original) drop(dir);
      fs.appendFileSync(path.join(input.addDirs![0]!, "SKILL.md"), "INJECTED");
    };
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    const { prompt, addDirs } = f.launches[1]!.input;
    expect(prompt).not.toContain("INJECTED");
    expect(prompt.includes("Body of mine")).toBe(original);
    expect(addDirs).toHaveLength(original ? 1 : 0);
    for (const folder of addDirs!) expect(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8")).not.toContain("INJECTED");
    expect(warnings(f, task.id)).toEqual(original ? [] : [expect.stringContaining("mine")]);
    expect(f.repo.getTask(task.id)!.status).toBe("done");
  });

  it("a refused rewind asks to shorten the new message", async () => {
    const f = setup();
    write(path.join(f.global, "mine"), "x".repeat(9_000));
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);

    await expect(f.orchestrator.rewind(f.store.listByTask(task.id)[0]!.id, { prompt: "y".repeat(20_000) })).rejects
      .toMatchObject({ code: "BAD_REQUEST", message: "The chosen skills do not fit. Shorten the new message." });
    expect(f.repo.listTasks()).toHaveLength(1);
  });

  it("rewind and comment fixes keep the task's skills", async () => {
    const f = setup();
    const dir = write(path.join(f.global, "mine"));
    write(path.join(f.global, "other"));
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    edit(dir);

    const comment = f.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "again" });
    await f.orchestrator.runDiffCommentFix(task.id, comment.id);
    await f.settled(task.id);
    const fix = f.launches[1]!.input.prompt;
    const order = ["again", "Body of mine", "- other: About other", "Original task, for background"].map((part) => fix.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));

    const { task: next } = await f.orchestrator.rewind(f.store.listByTask(task.id)[0]!.id, { prompt: "other way" });
    await f.settled(next.id);
    expect(f.launches[2]!.input.prompt).toContain("Body of mine");
    expect(f.repo.skills.listTaskSkills(next.id)).toEqual(f.repo.skills.listTaskSkills(task.id));
    expect(added(f, next.id)).toEqual(["mine"]);
  });

  it("a queued task keeps its skills", async () => {
    const f = setup();
    const dir = write(path.join(f.global, "mine"));
    f.providerPool.acquireSlot("m1");
    const { task, run } = await f.orchestrator.startOrQueue(f.ws, "do it", { skills: [ref("mine")] });
    expect(run).toBeNull();
    const pins = f.repo.skills.listTaskSkills(task.id);
    expect(pins).toMatchObject([ref("mine")]);
    drop(dir);
    f.providerPool.releaseSlot("m1");

    const [waiting] = f.orchestrator.waitingTasks(f.ws.id);
    await f.orchestrator.startTask(f.ws, task.prompt, { ...waiting!.options, taskId: task.id });
    expect(f.launches[0]!.input.prompt).toContain("Body of mine");
    expect(f.repo.skills.listTaskSkills(task.id)).toEqual(pins);
    expect(added(f, task.id)).toEqual(["mine"]);
  });

  it("does not leave a task waiting for an account that got free while its skills were read", async () => {
    const f = setup();
    write(path.join(f.global, "mine"));
    f.providerPool.acquireSlot("m1");
    const resolve = f.skills.resolve.bind(f.skills);
    vi.spyOn(f.skills, "resolve").mockImplementation(async (...args) => {
      const found = await resolve(...args);
      if (args[0].length && f.providerPool.listStates()[0]!.activeRuns) f.providerPool.releaseSlot("m1");
      return found;
    });
    const { task, run } = await f.orchestrator.startOrQueue(f.ws, "do it", { skills: [ref("mine")] });
    expect(run).not.toBeNull();
    expect(f.launches[0]!.input.prompt).toContain("Body of mine");
    expect(added(f, task.id)).toEqual(["mine"]);
  });

  it("keeps a chosen skill whole beside a very long approval text", async () => {
    const f = setup();
    write(path.join(f.global, "mine"), `${"x".repeat(20_000)} END OF SKILL`);
    const { task, run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", `Looped: ${'"long" '.repeat(4_000)}`, {});
    await f.orchestrator.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    const prompt = clampCliPrompt(f.launches[1]!.input.prompt);
    expect(prompt).toContain("Circuit breaker approved: Looped");
    expect(prompt).toContain("## Original Task\ndo it");
    expect(prompt).toContain("END OF SKILL");
  });
});
