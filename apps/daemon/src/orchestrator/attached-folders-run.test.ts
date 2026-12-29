import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { cleanup, setup, warnings } from "./run-skills.test.setup.js";

afterEach(cleanup);

function fixture(adapter = "claude-code") {
  const f = setup(adapter, { withSkills: false });
  const drafts = path.join(f.home, "drafts");
  const reference = path.join(f.home, "reference");
  fs.mkdirSync(drafts);
  fs.mkdirSync(reference);
  const workspace = f.repo.updateWorkspaceAttachedFolders(f.ws.id, [
    { id: "drafts", label: "Working notes", path: drafts, access: "read-write" },
    { id: "reference", label: "Reference", path: reference, access: "read-only" }
  ]);

  async function launch(permissionMode: "auto_edit" | "ask") {
    const { task, run } = await f.orchestrator.startOrQueue(workspace, "Review notes", { permissionMode });
    expect(run).not.toBeNull();
    expect(f.launches).toHaveLength(1);
    const { input, deny } = f.launches[0]!;
    if (adapter === "claude-code") expect(input.settingsFile).toBeTruthy();
    return { input, deny, warnings: warnings(f, task.id) };
  }

  return { drafts, reference, launch };
}

function claudePath(file: string) {
  return file.replaceAll("\\", "/").replace(/^([A-Z]):/i, (_, drive: string) => `/${drive.toLowerCase()}`);
}

it.each(["auto_edit", "ask"] as const)("applies %s access to attached folders", async (mode) => {
  const { drafts, reference, launch } = fixture();
  const { input, deny } = await launch(mode);
  const writable = mode === "auto_edit";
  expect(input.addDirs).toEqual(expect.arrayContaining([drafts, reference]));
  expect(input.writableDirs ?? []).toEqual(writable ? [drafts] : []);
  expect(input.prompt).toContain([
    "# Attached Folders",
    `- Working notes (${writable ? "read-write" : "read-only"}): ${drafts}`,
    `- Reference (read-only): ${reference}`
  ].join("\n"));

  for (const folder of [drafts, reference]) {
    const root = claudePath(folder);
    for (const target of [root, `${root}/**`]) {
      if (writable && folder === drafts) expect(deny).not.toContain(`Edit(${target})`);
      else expect(deny).toContain(`Edit(${target})`);
    }
  }
});

it("keeps a writable attachment read-only for Codex and warns", async () => {
  const { drafts, launch } = fixture("codex-cli");
  const { input, warnings } = await launch("auto_edit");
  expect(input.addDirs).toContain(drafts);
  expect(input.writableDirs).toBeUndefined();
  expect(input.prompt).toContain(`- Working notes (read-only): ${drafts}`);
  expect(warnings).toContain("Codex cannot enforce protected-path deny rules inside writable attached folders; keeping attached folders read-only for this run.");
});

it("denies reads and writes to protected paths inside a writable attachment", async () => {
  const { drafts, launch } = fixture();
  const protectedPaths = [".obsidian", ".trash", ".git"].map(name => path.join(drafts, name));
  for (const directory of protectedPaths) fs.mkdirSync(directory);
  const env = path.join(drafts, ".env");
  fs.writeFileSync(env, "");

  const { deny } = await launch("auto_edit");
  for (const file of [...protectedPaths, env]) {
    const target = claudePath(file);
    expect(deny).toContain(`Read(${target})`);
    expect(deny).toContain(`Edit(${target})`);
  }
  for (const directory of protectedPaths) {
    const target = `${claudePath(directory)}/**`;
    expect(deny).toContain(`Read(${target})`);
    expect(deny).toContain(`Edit(${target})`);
  }
});

it("warns and skips a deleted attachment while launching with the remaining folder", async () => {
  const { drafts, reference, launch } = fixture();
  fs.rmdirSync(drafts);

  const { input, warnings } = await launch("auto_edit");
  expect(input.addDirs).toContain(reference);
  expect(input.addDirs).not.toContain(drafts);
  expect(input.writableDirs ?? []).not.toContain(drafts);
  expect(input.prompt).not.toContain(drafts);
  expect(warnings).toContainEqual(expect.stringContaining("Working notes"));
});

it("preserves a near-limit task prompt by omitting optional attached folder hints and overflow flags", async () => {
  const f = setup("claude-code", { withSkills: false });
  const drafts = path.join(f.home, "d".repeat(120));
  fs.mkdirSync(drafts);
  const workspace = f.repo.updateWorkspaceAttachedFolders(f.ws.id, [
    { id: "drafts", label: "Working notes", path: drafts, access: "read-only" }
  ]);
  const ending = "KEEP_TASK_ENDING_VERBATIM";
  const prompt = `${"t".repeat(23_600)} ${ending}`;
  const { task } = await f.orchestrator.startOrQueue(workspace, prompt, { permissionMode: "auto_edit" });
  const { input } = f.launches[0]!;
  expect(input.prompt).toContain(ending);
  expect(input.prompt).not.toContain("prompt truncated");
  expect(warnings(f, task.id).join("\n")).toMatch(/budget|Omitted/);
});

it("keeps attached folders when generated repository context fills the prompt budget", async () => {
  const f = setup("claude-code", { withSkills: false });
  const drafts = path.join(f.home, "drafts");
  fs.mkdirSync(drafts);
  fs.writeFileSync(path.join(f.ws.rootPath, "bigcontext.ts"), `export const contextToken = "${"x".repeat(24_000)}";\n`);
  execFileSync("git", ["-C", f.ws.rootPath, "add", "bigcontext.ts"]);
  execFileSync("git", ["-C", f.ws.rootPath, "-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "add context"]);
  const workspace = f.repo.updateWorkspaceAttachedFolders(f.ws.id, [
    { id: "drafts", label: "Working notes", path: drafts, access: "read-only" }
  ]);
  await f.orchestrator.startOrQueue(workspace, "Check contextToken against docs", { permissionMode: "auto_edit" });
  const { input } = f.launches[0]!;
  expect(input.addDirs).toContain(drafts);
  expect(input.prompt).toContain("Check contextToken against docs");
  expect(input.prompt).toContain(`# Attached Folders\n- Working notes (read-only): ${drafts}`);
});

it("keeps mandatory instructions intact when overflowing context leaves under 22 spare chars", async () => {
  const f = setup("claude-code", { withSkills: false });
  const drafts = path.join(f.home, "drafts");
  fs.mkdirSync(drafts);
  fs.writeFileSync(path.join(f.ws.rootPath, "bigcontext.ts"), `export const contextToken = "${"x".repeat(24_000)}";\n`);
  execFileSync("git", ["-C", f.ws.rootPath, "add", "bigcontext.ts"]);
  execFileSync("git", ["-C", f.ws.rootPath, "-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "add context"]);
  const workspace = f.repo.updateWorkspaceAttachedFolders(f.ws.id, [
    { id: "drafts", label: "Working notes", path: drafts, access: "read-only" }
  ]);
  const prefix = "Apply the smallest targeted fix for this issue and run the relevant test:\n\n";
  const hint = `\n\n# Attached Folders\n- Working notes (read-only): ${drafts}\nDo not read or edit .git, .obsidian, .trash, or protected secret files inside attached folders.`;
  const argvCost = drafts.length + 13;
  const ending = "KEEP_contextToken_ENDING";
  const pad = 24_000 - prefix.length - hint.length - argvCost - ending.length - 10;
  const prompt = `${"t".repeat(pad)}${ending}`;
  await f.orchestrator.startOrQueue(workspace, prompt, { permissionMode: "auto_edit" });
  const { input } = f.launches[0]!;
  expect(input.prompt).toContain(ending);
  expect(input.prompt).toContain(`# Attached Folders\n- Working notes (read-only): ${drafts}`);
  expect(input.prompt).not.toContain("prompt truncated");
});
