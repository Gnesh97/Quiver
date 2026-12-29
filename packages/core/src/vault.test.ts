import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VaultConfigSchema, WorkspaceSchema } from "@acp/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as processTree from "./process-tree.js";
import {
  commitVaultFiles, findVaultCommitBySyncId, gitRepoTopLevel, isForbiddenVaultRelPath, isMarkdownRelPath, isVaultGitRepo,
  loadVaultConfig, readFileHash, resolveReadOnlyVaultFolders, resolveVaultEditPath, resolveVaultSubpath,
  saveVaultConfig, scrubSecretsOnly, sha256, undoVaultCommit, unstageMatchingCommitPaths, validateVaultRoot
} from "./index.js";

const project = "🏰 300-Projects/app";
let temp: string;
let root: string;
let app: string;

beforeEach(() => {
  temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "vault-")));
  root = path.join(temp, "vault");
  app = path.join(root, project);
  fs.mkdirSync(app, { recursive: true });
});

afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));

it("preserves notes and masks only credentials", () => {
  const note = "Send C:\\Users\\me\\notes\\plan.md to user@example.com.";
  const secrets = [
    "sk-abcdefgh12345678", "ghp_abcdefgh123456789012", "github_pat_abcdefgh123456789012",
    "AKIA1234567890ABCDEF", "AIzaabcdefgh123456789012", "eyJabc.def.ghi",
    "-----BEGIN PRIVATE KEY-----\nbody\n-----END PRIVATE KEY-----",
    "token=hidden", "passwd=hidden", "password=hidden", "Bearer abcdefgh12345678",
    "https://user:pass@example.com"
  ];
  const result = scrubSecretsOnly([note, ...secrets].join("\n"));
  expect(result.maskedCount).toBe(secrets.length);
  expect(result.text.split("\n")[0]).toBe(note);
  expect(result.text).not.toMatch(/hidden|user:pass|body|abcdefgh|AKIA|eyJ/);
});

it("uses the attached folder policy for vault roots", () => {
  const opts = { homeDir: temp, dataDir: path.join(temp, "data"), configDir: path.join(temp, "config") };
  const ssh = path.join(temp, ".ssh");
  for (const dir of [ssh, opts.dataDir, opts.configDir]) fs.mkdirSync(dir);
  expect(validateVaultRoot(root, opts)).toBe(root);
  for (const dir of [temp, ssh, opts.dataDir, opts.configDir]) {
    expect(() => validateVaultRoot(dir, opts)).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
  }
  if (process.platform === "win32") {
    expect(() => validateVaultRoot(root, { ...opts, env: { SystemRoot: root } }))
      .toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
  }
});

it("resolves Unicode folders and permits missing descendants only when requested", () => {
  expect(resolveVaultSubpath(root, project)).toBe(app);
  expect(resolveVaultEditPath(root, project, "new\\note.md")).toBe(path.join(app, "new", "note.md"));
  expect(resolveVaultEditPath(root, "missing", "note.md")).toBe(path.join(root, "missing", "note.md"));
  fs.writeFileSync(path.join(app, "file"), "note");
  for (const rel of ["missing", project + "/file", ""]) {
    expect(() => resolveVaultSubpath(root, rel)).toThrow(expect.objectContaining({ code: "BAD_REQUEST" }));
  }
});

it("allows only regular Markdown edit targets", () => {
  for (const rel of ["image.png", "paper.pdf", "notes.txt"]) {
    expect(isMarkdownRelPath(rel)).toBe(false);
    expect(() => resolveVaultEditPath(root, project, rel)).toThrow(/Markdown/);
  }
  const note = path.join(app, "note.MARKDOWN");
  fs.writeFileSync(note, "existing");
  expect(resolveVaultEditPath(root, project, "note.MARKDOWN")).toBe(note);
  fs.mkdirSync(path.join(app, "folder.md"));
  expect(() => resolveVaultEditPath(root, project, "folder.md")).toThrow(/regular file/);
  if (process.platform !== "win32") {
    fs.symlinkSync(note, path.join(app, "alias.md"));
    expect(() => resolveVaultEditPath(root, project, "alias.md")).toThrow(/regular file/);
  }
});

it("blocks unsafe paths in both folder and edit inputs", () => {
  for (const rel of ["", "a\0b", "..", "a/../b", "/abs", "C:foo", "a\\.Obsidian/x", ".trash", ".GIT", "a/.env", "a/prod.key"]) {
    expect(isForbiddenVaultRelPath(rel)).toBe(true);
    expect(() => resolveVaultSubpath(root, rel, { allowMissing: true })).toThrow();
    expect(() => resolveVaultEditPath(root, project, rel)).toThrow();
  }
  expect(() => resolveVaultEditPath(root, project, ".env")).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
});

it("rejects links outside each boundary and aliases to denied paths", () => {
  const shared = path.join(root, "shared");
  const metadata = path.join(root, ".obsidian");
  fs.mkdirSync(shared);
  fs.mkdirSync(metadata);
  fs.symlinkSync(temp, path.join(root, "outside"), "junction");
  fs.symlinkSync(shared, path.join(app, "other"), "junction");
  fs.symlinkSync(metadata, path.join(root, "alias"), "junction");
  const forbidden = expect.objectContaining({ code: "FORBIDDEN" });
  expect(() => resolveVaultSubpath(root, "outside/new", { allowMissing: true })).toThrow(forbidden);
  expect(() => resolveVaultEditPath(root, project, "other/new/note.md")).toThrow(forbidden);
  expect(() => resolveVaultSubpath(root, "alias")).toThrow(forbidden);
});

it("hashes raw bytes and distinguishes missing files", () => {
  const file = path.join(app, "note.md");
  expect(readFileHash(file)).toBeNull();
  fs.writeFileSync(file, Buffer.from([0xff, 0]));
  expect(readFileHash(file)).toBe(sha256(Buffer.from([0xff, 0])));
  expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

it("defaults invalid configs and persists validated JSON on create and rewrite", async () => {
  const file = path.join(temp, "config", "vault.json");
  const defaults = VaultConfigSchema.parse({});
  expect(loadVaultConfig(file)).toEqual(defaults);
  const config = VaultConfigSchema.parse({ rootPath: root, sharedFolders: [project] });
  expect(await saveVaultConfig(file, config)).toEqual(config);
  expect(loadVaultConfig(file)).toEqual(config);
  if (process.platform !== "win32") {
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.chmodSync(file, 0o640);
  }
  fs.writeFileSync(file, "{");
  expect(loadVaultConfig(file)).toEqual(defaults);
  await saveVaultConfig(file, config);
  expect(fs.readFileSync(file, "utf8").trimEnd()).toBe(JSON.stringify(config, null, 2));
  if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o640);
});

it("deduplicates read-only folders and warns about missing and overlapping entries", () => {
  const rootPath = path.join(root, "repo");
  fs.mkdirSync(rootPath);
  const timestamp = new Date().toISOString();
  const workspace = WorkspaceSchema.parse({
    id: "w", name: "work", rootPath, vaultSubpath: project, createdAt: timestamp, updatedAt: timestamp
  });
  const config = VaultConfigSchema.parse({ rootPath: root, sharedFolders: ["missing", "repo", project, project + "/."] });
  const opts = { dataDir: path.join(temp, "data") };
  const result = resolveReadOnlyVaultFolders(config, workspace, opts);
  expect(result.active).toEqual([{ id: "vault:" + project, path: app, label: "app", access: "read-only" }]);
  expect(result.warnings.join("\n")).toContain('Skipped vault folder "missing"');
  expect(result.warnings.join("\n")).toContain('Skipped vault folder "repo"');
  expect(resolveReadOnlyVaultFolders(config, workspace, { dataDir: root }).warnings).toHaveLength(1);
});

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root, encoding: "utf8", stdio: "pipe"
  });
}

function initRepo(): void {
  git("init", "--template=");
  git("config", "core.hooksPath", ".git/no-hooks");
  git("config", "commit.gpgsign", "false");
  git("config", "user.name", "Vault Test");
  git("config", "user.email", "vault@example.com");
}

it("propagates pre-aborted Git operations", async () => {
  const opts = { signal: AbortSignal.abort() };
  const note = path.join(app, "note.md");
  for (const operation of [
    () => gitRepoTopLevel(app, opts),
    () => isVaultGitRepo(app, opts),
    () => commitVaultFiles(app, [note], "skip", opts),
    () => undoVaultCommit(app, "HEAD", [note], opts)
  ]) {
    await expect(operation()).rejects.toMatchObject({ reason: "stopped" });
  }
});

it("cleans up the index when cancelled after git add", async () => {
  initRepo();
  const note = path.join(app, "new.md");
  fs.writeFileSync(note, "new");
  const controller = new AbortController();
  const run = processTree.runProcess;
  const spy = vi.spyOn(processTree, "runProcess").mockImplementation(async (command, args, opts) => {
    const result = await run(command, args, opts);
    if (args.includes("add")) controller.abort();
    return result;
  });
  try {
    await expect(commitVaultFiles(app, [note], "Cancelled", { signal: controller.signal }))
      .rejects.toMatchObject({ reason: "stopped" });
    expect(git("ls-files", "--stage")).toBe("");
  } finally {
    spy.mockRestore();
  }
});

it("restores the staged blob and removes a new index entry when a hook rejects the commit", async () => {
  initRepo();
  const tracked = path.join(app, "note[1].md");
  const fresh = path.join(app, "new.md");
  fs.writeFileSync(tracked, "base");
  await commitVaultFiles(app, [tracked], "Initial");
  // Pre-staged target changes must be preserved by skipping auto-commit.
  fs.writeFileSync(tracked, "staged");
  git("add", "--", ":(top,literal)" + project + "/note[1].md");
  const stagedBefore = git("ls-files", "--stage", "-z");
  fs.writeFileSync(tracked, "generated");
  expect(await commitVaultFiles(app, [tracked], "Skip staged")).toBeNull();
  expect(git("ls-files", "--stage", "-z")).toBe(stagedBefore);
  expect(fs.readFileSync(tracked, "utf8")).toBe("generated");

  // Reset tracked index to HEAD and verify a failing pre-commit hook restores the prior index cleanly.
  git("reset", "-q", "HEAD", "--", ":(top,literal)" + project + "/note[1].md");
  const before = git("ls-files", "--stage", "-z");
  fs.writeFileSync(tracked, "generated");
  fs.writeFileSync(fresh, "new");
  const hooks = path.join(root, ".git", "no-hooks");
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await expect(commitVaultFiles(app, [tracked, fresh], "Rejected")).rejects.toThrow();
  expect(git("ls-files", "--stage", "-z")).toBe(before);
  expect(fs.readFileSync(tracked, "utf8")).toBe("generated");
  expect(fs.readFileSync(fresh, "utf8")).toBe("new");
});

it("rejects protected directories as vault roots", () => {
  const obsidian = path.join(root, ".obsidian");
  fs.mkdirSync(obsidian, { recursive: true });
  expect(() => validateVaultRoot(obsidian, { dataDir: path.join(temp, "data") })).toThrow(/Protected directory/);
});

it("records the commit created by commitVaultFiles even if HEAD moves before rev-parse", async () => {
  initRepo();
  const note = path.join(app, "race.md");
  fs.writeFileSync(note, "v1");
  const run = processTree.runProcess;
  let racedSha = "";
  const spy = vi.spyOn(processTree, "runProcess").mockImplementation(async (command, args, opts) => {
    const res = await run(command, args, opts);
    if (args.includes("commit") && !racedSha) {
      const m = /^\[[^\]]*\s([0-9a-f]{7,40})\]/m.exec(res.stdout);
      const created = git("rev-parse", `${m![1]}^{commit}`).trim();
      racedSha = git("commit-tree", "HEAD^{tree}", "-p", created, "-m", "Concurrent").trim();
      git("update-ref", "HEAD", racedSha, created);
    }
    return res;
  });
  try {
    const recorded = await commitVaultFiles(app, [note], "Vault sync");
    expect(recorded).not.toBe(racedSha);
    expect(git("log", "-1", "--format=%s", recorded!).trim()).toBe("Vault sync");
  } finally {
    spy.mockRestore();
  }
});

it("keeps a commit that advances HEAD between the check and update-ref", async () => {
  initRepo();
  const note = path.join(app, "note.md");
  fs.writeFileSync(note, "base");
  const base = await commitVaultFiles(app, [note], "Initial");
  expect(await undoVaultCommit(app, base!, [note])).toEqual({
    resetCommit: false, notice: "Notes restored. The initial vault commit was kept."
  });
  fs.writeFileSync(note, "updated");
  const sha = await commitVaultFiles(app, [note], "Update");
  const newer = git("commit-tree", "HEAD^{tree}", "-p", sha!, "-m", "Newer").trim();
  const run = processTree.runProcess;
  const spy = vi.spyOn(processTree, "runProcess").mockImplementation((command, args, opts) => {
    if (args.includes("update-ref")) git("update-ref", "HEAD", newer, sha!);
    return run(command, args, opts);
  });
  try {
    expect(await undoVaultCommit(app, sha!, [note])).toEqual({
      resetCommit: false, notice: "Notes restored. Newer vault commits were kept."
    });
    expect(git("rev-parse", "HEAD").trim()).toBe(newer);
  } finally {
    spy.mockRestore();
  }
});

it("commits and undoes only the selected note, preserving unrelated bytes and index entries", async () => {
  const note = path.join(app, "note.md");
  const staged = path.join(root, "staged.md");
  const unstaged = path.join(root, "unstaged.md");
  expect(await isVaultGitRepo(app)).toBe(false);
  expect(await commitVaultFiles(app, [note], "skip")).toBeNull();
  initRepo();
  for (const file of [note, staged, unstaged]) fs.writeFileSync(file, "base");
  git("add", "--", "staged.md", "unstaged.md", project + "/note.md");
  git("commit", "-m", "Initial");
  const base = git("rev-parse", "HEAD").trim();
  expect(await gitRepoTopLevel(app)).toBe(root);
  expect(await commitVaultFiles(app, [note], "skip")).toBeNull();
  await expect(commitVaultFiles(app, [path.join(temp, "outside")], "invalid")).rejects.toThrow();

  fs.writeFileSync(staged, "index");
  git("add", "--", "staged.md");
  fs.writeFileSync(staged, "index plus local");
  fs.writeFileSync(unstaged, "local");
  const unrelated = () => ({
    status: git("status", "--porcelain", "--", "staged.md", "unstaged.md"),
    index: git("ls-files", "--stage", "--", "staged.md", "unstaged.md"),
    bytes: [fs.readFileSync(staged), fs.readFileSync(unstaged)]
  });
  const before = unrelated();
  fs.writeFileSync(note, "updated");
  const sha = await commitVaultFiles(app, [note], "Update note");
  expect(sha).toBe(git("rev-parse", "HEAD").trim());
  expect(git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").trim()).toBe(project + "/note.md");
  expect(unrelated()).toEqual(before);
  expect(await commitVaultFiles(app, [note], "skip")).toBeNull();

  fs.writeFileSync(note, "base");
  expect(await undoVaultCommit(app, sha!, [note])).toEqual({ resetCommit: true, notice: null });
  expect(git("rev-parse", "HEAD").trim()).toBe(base);
  expect(git("status", "--porcelain", "--", project + "/note.md")).toBe("");
  expect(unrelated()).toEqual(before);

  fs.writeFileSync(note, "updated again");
  const older = await commitVaultFiles(app, [note], "Update again");
  git("commit", "--allow-empty", "-m", "Newer");
  const head = git("rev-parse", "HEAD");
  expect(await undoVaultCommit(app, older!, [note])).toEqual({
    resetCommit: false, notice: "Notes restored. Newer vault commits were kept."
  });
  expect(git("rev-parse", "HEAD")).toBe(head);
});

it("captures short hashes under core.abbrev=5, finds Quiver-Sync commits, and keeps staged deletions on undo", async () => {
  initRepo();
  git("config", "core.abbrev", "5");
  const note = path.join(app, "abbrev.md");
  fs.writeFileSync(note, "v1");
  const sha = await commitVaultFiles(app, [note], "notes: update app\n\nQuiver-Sync: vs_abc12345");
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
  git("commit", "--allow-empty", "-m", "Later commit");
  expect(await findVaultCommitBySyncId(app, "vs_abc12345", undefined, [{ file: note, content: "v1" }])).toBe(sha);
  expect(await findVaultCommitBySyncId(app, "vs_abc12345", undefined, [
    { file: note, content: "v1" }, { file: path.join(app, "unchanged.md"), content: "same" }
  ])).toBe(sha);
  // Same path subset with modified committed content must be rejected.
  expect(await findVaultCommitBySyncId(app, "vs_abc12345", undefined, [{ file: note, content: "tampered" }])).toBeNull();
  expect(await findVaultCommitBySyncId(app, "vs_missing")).toBeNull();

  // Amended commit adding an unrelated file must be rejected even if the trailer survives.
  const extra = path.join(root, "unrelated.md");
  fs.writeFileSync(extra, "user work");
  git("add", "unrelated.md");
  const amended = path.join(app, "amended.md");
  fs.writeFileSync(amended, "v1");
  await commitVaultFiles(app, [amended], "notes: update app\n\nQuiver-Sync: vs_amend01");
  git("add", "unrelated.md");
  git("commit", "--amend", "--no-edit");
  expect(await findVaultCommitBySyncId(app, "vs_amend01", undefined, [{ file: amended, content: "v1" }])).toBeNull();

  // Interrupted undo after update-ref: skip cleanly when index.lock is held, otherwise unstage matching entries.
  const stagedSync = path.join(app, "interrupted.md");
  fs.writeFileSync(stagedSync, "added by sync");
  const interruptedSha = await commitVaultFiles(app, [stagedSync], "Added by sync");
  git("update-ref", "HEAD", `${interruptedSha}^1`, interruptedSha!);
  expect(git("diff", "--cached", "--name-only")).toContain("interrupted.md");
  const lockFile = path.join(root, ".git", "index.lock");
  fs.writeFileSync(lockFile, "");
  try {
    await unstageMatchingCommitPaths(app, interruptedSha!, [stagedSync]);
    expect(git("diff", "--cached", "--name-only")).toContain("interrupted.md");
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
  await unstageMatchingCommitPaths(app, interruptedSha!, [stagedSync]);
  expect(git("diff", "--cached", "--name-only")).not.toContain("interrupted.md");

  // Stage a deletion on a sync target while leaving its working file untouched.
  const tracked = path.join(app, "del.md");
  fs.writeFileSync(tracked, "base");
  await commitVaultFiles(app, [tracked], "Base");
  fs.writeFileSync(tracked, "sync");
  const syncSha = await commitVaultFiles(app, [tracked], "Sync");
  git("rm", "--cached", "--", ":(top,literal)" + project + "/del.md");
  expect(await undoVaultCommit(app, syncSha!, [tracked])).toEqual({
    resetCommit: false, notice: "Notes restored. Newer staged changes in Git were kept."
  });
  expect(git("rev-parse", "HEAD").trim()).toBe(syncSha);
});
