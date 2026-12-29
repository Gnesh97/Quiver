import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as core from "@acp/core";
import type { ProvidersConfigLoader } from "@acp/core";
import type { AdapterContract, AdapterRunInput, WsServerMessage } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { VaultStore } from "../db/vault-store.js";
import { ProviderPool } from "../orchestrator/provider-pool.js";
import { VaultSyncService } from "./vault-sync-service.js";

vi.mock("@acp/core", { spy: true });

const subpath = "🏰 300-Projects/app";
const original = Buffer.from("\uFEFFOriginal\r\n");
const edit = { action: "update", relPath: "note.md", summary: "Update", content: "Revised 🏰\n" };
const proposal = { summary: "Notes", edits: [edit] };
let dir: string;
let root: string;
let note: string;
let db: ReturnType<typeof openDatabase>;
let repo: DaemonRepository;
let service: VaultSyncService;
let workspaceId: string;
let response: unknown;
let calls: AdapterRunInput[];
let events: WsServerMessage[];
let settings: string[];
let onCliStart: (() => void) | undefined;

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

function write(rel: string, bytes: string | Buffer) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

function initGit() {
  git("init", "-q");
  git("config", "user.email", "test@example.org");
  git("config", "user.name", "Vault Test");
  git("config", "core.autocrlf", "false");
  git("config", "commit.gpgsign", "false");
  git("add", ".");
  git("commit", "-qm", "Initial");
}

function open() {
  const dataDir = path.join(dir, "data");
  db = openDatabase(path.join(dataDir, "acp.sqlite"));
  runMigrations(db);
  repo = new DaemonRepository(db);
  const member = {
    id: "fake", adapter: "fake", label: "fake", binary: process.execPath, priority: 1,
    concurrencyLimit: 1, windowLimit: 100, windowDurationSec: 60, enabled: true
  };
  const loader = {
    getConfig: () => ({
      memberships: [member], defaultCooldownSec: 60, errorRules: { rate_limit: [], auth: [], transient: [] },
      quota: { criticalRatio: 0.85, minHeadroomGain: 0.2 }
    }),
    getMembership: (id: string) => id === member.id ? member : undefined
  };
  const adapter = {
    id: "claude-code", binary: "fake-cli",
    buildCommand(input: AdapterRunInput) {
      calls.push(input);
      onCliStart?.();
      settings.push(fs.readFileSync(input.settingsFile!, "utf8"));
      const output = JSON.stringify(response);
      return { command: process.execPath, args: ["-e", `process.stdout.write(${JSON.stringify(output)})`], cwd: input.cwd };
    },
    parseLine: (line: string) => ({ type: "run.output", summary: line, data: {}, highSignal: false })
  } as unknown as AdapterContract;
  service = new VaultSyncService({
    repo, vaultStore: new VaultStore(db), dataDir, configDir: path.join(dir, "config"),
    providerPool: new ProviderPool(repo, loader as unknown as ProvidersConfigLoader),
    resolveAdapter: () => adapter, onBroadcast: (event) => events.push(event)
  });
}

async function reopen() {
  await service.stop();
  db.close();
  open();
}

beforeEach(async () => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-vault-")));
  root = path.join(dir, "vault");
  note = write(path.join(subpath, edit.relPath), original);
  fs.mkdirSync(path.join(dir, "workspace"));
  calls = [];
  events = [];
  settings = [];
  onCliStart = undefined;
  response = proposal;
  open();
  workspaceId = repo.createWorkspace({ name: "App", rootPath: path.join(dir, "workspace") }).id;
  repo.updateWorkspaceVaultSubpath(workspaceId, subpath);
  await service.updateConfig({ rootPath: root, mode: "preview" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await service?.stop();
  db?.close();
  await vi.waitFor(() => fs.rmSync(dir, { recursive: true, force: true }), { timeout: 10_000 });
});

const propose = () => service.proposeForTask(workspaceId);

describe("VaultSyncService", () => {
  it("binds apply and undo to the original root and apply to the exact workspace folder", async () => {
    const { id } = await propose();
    const other = path.join(dir, "other");
    const copy = path.join(other, subpath, edit.relPath);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, original);
    await service.updateConfig({ rootPath: other });
    await expect(service.applySync(id)).rejects.toMatchObject({ code: "CONFLICT" });
    await service.updateConfig({ rootPath: root });
    for (const folder of ["different", null]) {
      repo.updateWorkspaceVaultSubpath(workspaceId, folder);
      await expect(service.applySync(id)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(new VaultStore(db).getSync(id)?.status).toBe("pending_review");
    }
    repo.updateWorkspaceVaultSubpath(workspaceId, subpath);
    await service.applySync(id);
    fs.writeFileSync(copy, edit.content);
    await service.updateConfig({ rootPath: other });
    await expect(service.undoSync(id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(fs.readFileSync(copy, "utf8")).toBe(edit.content);
  });

  it("blocks shared folders during proposal and after a configuration change", async () => {
    const { id } = await propose();
    await service.updateConfig({ sharedFolders: [subpath] });
    await expect(propose()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(service.applySync(id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(new VaultStore(db).getSync(id)?.status).toBe("pending_review");
    expect(fs.readFileSync(note)).toEqual(original);
  });

  it("uses the prompt bytes as the baseline when Obsidian saves during CLI startup", async () => {
    onCliStart = () => fs.writeFileSync(note, "Obsidian save");
    const preview = await propose();
    expect(calls[0]?.prompt).toContain("Original");
    expect(preview.edits[0]?.baseHash).toBe(core.sha256(original));
    await expect(service.applySync(preview.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(fs.readFileSync(note, "utf8")).toBe("Obsidian save");
  });

  it("preserves a save during Git undo and reports the skipped note", async () => {
    initGit();
    const { id } = await propose();
    await service.applySync(id);
    vi.spyOn(core, "undoVaultCommit").mockImplementationOnce(async () => {
      fs.writeFileSync(note, "Saved during undo");
      return { resetCommit: false, notice: "Git notice" };
    });
    const undone = await service.undoSync(id);
    expect(undone.status).toBe("undone");
    expect(undone.undoNotice).toContain("Git notice");
    expect(undone.undoNotice).toContain(edit.relPath);
    expect(fs.readFileSync(note, "utf8")).toBe("Saved during undo");
  });

  it("keeps outside edits on Git failure after persisting the applying snapshot", async () => {
    const store = new VaultStore(db);
    const { id } = await propose();
    vi.spyOn(core, "isVaultGitRepo").mockResolvedValueOnce(true);
    vi.spyOn(core, "commitVaultFiles").mockImplementationOnce(async () => {
      expect(store.getSync(id)?.status).toBe("applying");
      expect(fs.existsSync(store.getSync(id)!.snapshotPath!)).toBe(true);
      fs.writeFileSync(note, "Saved during apply");
      throw new Error(`Git failed at ${note}`);
    });
    await expect(service.applySync(id)).rejects.toThrow("Vault operation failed.");
    expect(store.getSync(id)).toMatchObject({ status: "applied", commitSha: null });
    expect(store.getSync(id)?.undoNotice).toContain(edit.relPath);
    expect(fs.readFileSync(note, "utf8")).toBe("Saved during apply");
  });

  it.each([true, false])("reconciles an interrupted apply with written notes = %s", async (written) => {
    const store = new VaultStore(db);
    const { id } = await propose();
    await service.applySync(id);
    const snapshot = store.getSync(id)!.snapshotPath!;
    store.updateSync(id, { status: "applying" });
    if (!written) fs.writeFileSync(note, original);
    const running = store.createSync({ workspaceId, vaultRoot: root, vaultSubpath: subpath, mode: "preview" });
    await reopen();
    await service.reconcileInterruptedSyncs();
    expect(new VaultStore(db).getSync(running.id)?.status).toBe("failed");
    if (written) {
      expect(new VaultStore(db).getSync(id)?.status).toBe("applied");
      expect((await service.undoSync(id)).status).toBe("undone");
    } else {
      expect(new VaultStore(db).getSync(id)).toMatchObject({
        status: "pending_review", snapshotPath: null, edits: [{ appliedHash: null }]
      });
    }
    expect(fs.existsSync(snapshot)).toBe(false);
    expect(fs.readFileSync(note)).toEqual(original);
  });

  it("rejects a non-Markdown edit", async () => {
    response = { ...proposal, edits: [{ ...edit, action: "create", relPath: "image.png" }] };
    await expect(propose()).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("rejects secret-bearing filenames and replacements for notes not shown in full", async () => {
    response = { ...proposal, edits: [{ ...edit, action: "create", relPath: "sk-1234567890abcdef123456.md" }] };
    await expect(propose()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    onCliStart = () => write(path.join(subpath, "unseen.md"), "Unseen original");
    response = { ...proposal, edits: [{ action: "update", relPath: "unseen.md", summary: "Replace", content: "Wiped" }] };
    await expect(propose()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(fs.readFileSync(path.join(root, subpath, "unseen.md"), "utf8")).toBe("Unseen original");
  });

  it("rejects an oversized existing target before snapshotting", async () => {
    const { id } = await propose();
    fs.writeFileSync(note, "x".repeat(130 * 1024));
    await expect(service.applySync(id)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(new VaultStore(db).getSync(id)?.status).toBe("pending_review");
  });

  it("rolls back a partially applied multi-note sync on restart instead of marking it applied", async () => {
    const second = write(path.join(subpath, "second.md"), "Second original");
    response = {
      ...proposal,
      edits: [edit, { action: "update", relPath: "second.md", summary: "Update second", content: "Second revised" }]
    };
    const { id } = await propose();
    const store = new VaultStore(db);
    await service.applySync(id);
    // Simulate crash after writing only the first note while second note stayed at baseHash.
    fs.writeFileSync(second, "Second original");
    store.updateSync(id, { status: "applying" });
    await reopen();
    await service.reconcileInterruptedSyncs();
    expect(new VaultStore(db).getSync(id)).toMatchObject({ status: "pending_review", snapshotPath: null });
    expect(fs.readFileSync(note)).toEqual(original);
    expect(fs.readFileSync(second, "utf8")).toBe("Second original");
  });

  it("preserves an oversized in-place write racing into the displaced inode on apply", async () => {
    const { id } = await propose();
    const origRename = fs.renameSync;
    const huge = "H".repeat(135 * 1024);
    let raced = false;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
      const res = origRename.call(fs, oldPath, newPath);
      if (!raced && String(newPath) === note && path.basename(String(oldPath)).startsWith(".quiver-tmp-")) {
        raced = true;
        // Write to the displaced hard-link backup inode (mirrors an open handle write on POSIX across all OSes).
        const backupName = fs.readdirSync(path.dirname(note)).find((name) => name.startsWith(".quiver-orig-"))!;
        fs.writeFileSync(path.join(path.dirname(note), backupName), huge, "utf8");
      }
      return res;
    });
    try {
      await expect(service.applySync(id)).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(note, "utf8")).toBe(huge);
    expect(new VaultStore(db).getSync(id)?.status).toBe("pending_review");
  });

  it("releases the undo claim when write fails before any mutation so undo can be retried", async () => {
    const { id } = await propose();
    await service.applySync(id);
    const origWrite = fs.writeFileSync;
    let failed = false;
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((target, data, opts) => {
      if (!failed && typeof target === "string" && path.basename(target).startsWith(".quiver-tmp-")) {
        failed = true;
        throw Object.assign(new Error("EACCES: read-only"), { code: "EACCES" });
      }
      return origWrite.call(fs, target, data, opts as never);
    });
    try {
      await expect(service.undoSync(id)).rejects.toThrow("Vault operation failed.");
    } finally {
      spy.mockRestore();
    }
    expect(new VaultStore(db).getSync(id)?.status).toBe("applied");
    expect((await service.undoSync(id)).status).toBe("undone");
    expect(fs.readFileSync(note)).toEqual(original);
  });

  it("resumes an interrupted undoing sync and restores remaining notes", async () => {
    const second = write(path.join(subpath, "second.md"), "Second original");
    response = {
      ...proposal,
      edits: [edit, { action: "update", relPath: "second.md", summary: "Update second", content: "Second revised" }]
    };
    const { id } = await propose();
    await service.applySync(id);
    const store = new VaultStore(db);
    const snapshot = store.getSync(id)!.snapshotPath!;
    // Simulate crash after restoring note 1 but before restoring note 2.
    fs.writeFileSync(note, original);
    store.updateSync(id, { status: "undoing" });
    await reopen();
    await service.reconcileInterruptedSyncs();
    expect(new VaultStore(db).getSync(id)).toMatchObject({ status: "undone", snapshotPath: null });
    expect(fs.readFileSync(note)).toEqual(original);
    expect(fs.readFileSync(second, "utf8")).toBe("Second original");
    expect(fs.existsSync(snapshot)).toBe(false);
  });

  it("recovers a completed commit SHA via Quiver-Sync trailer after restart", async () => {
    initGit();
    const { id } = await propose();
    await service.applySync(id);
    const head = git("rev-parse", "HEAD").trim();
    const store = new VaultStore(db);
    // Simulate crash right after git commit finished before commit_sha was persisted.
    store.updateSync(id, { status: "applying", commitSha: null });
    await reopen();
    await service.reconcileInterruptedSyncs();
    expect(new VaultStore(db).getSync(id)).toMatchObject({ status: "applied", commitSha: head });
    const undone = await service.undoSync(id);
    expect(undone.status).toBe("undone");
    expect(git("rev-parse", "HEAD").trim()).not.toBe(head);
    expect(fs.readFileSync(note)).toEqual(original);
  });

  it("stops a surviving vault CLI process on restart only when PID and start time match", async () => {
    const store = new VaultStore(db);
    const running = store.createSync({ workspaceId, vaultRoot: root, vaultSubpath: subpath, mode: "preview", status: "running" });
    store.setCliProcess(running.id, 4242, 123456);
    const aliveSpy = vi.spyOn(core, "isProcessAlive").mockReturnValue(true);
    const startSpy = vi.spyOn(core, "processStartTime").mockResolvedValueOnce(123456);
    const killSpy = vi.spyOn(core, "killProcessTree").mockResolvedValueOnce(undefined);
    await service.reconcileInterruptedSyncs();
    expect(killSpy).toHaveBeenCalledWith(4242, 500);
    expect(store.getSync(running.id)).toMatchObject({ status: "failed", cliPid: null, cliStartedAt: null });

    const other = store.createSync({ workspaceId, vaultRoot: root, vaultSubpath: subpath, mode: "preview", status: "running" });
    store.setCliProcess(other.id, 4242, 123456);
    startSpy.mockResolvedValueOnce(999999);
    await service.reconcileInterruptedSyncs();
    expect(killSpy).toHaveBeenCalledTimes(1);
    aliveSpy.mockRestore();
  });

  it("preserves concurrent saves during apply and rolls back earlier files", async () => {
    const second = write(path.join(subpath, "second.md"), "Second original");
    response = {
      ...proposal,
      edits: [edit, { action: "update", relPath: "second.md", summary: "Update second", content: "Second revised" }]
    };
    const { id } = await propose();
    const origMkdir = fs.mkdirSync;
    let saved = false;
    const spy = vi.spyOn(fs, "mkdirSync").mockImplementation((target, opts) => {
      const res = origMkdir.call(fs, target, opts);
      if (!saved && String(target) === path.dirname(second)) {
        // After writing note 1, second.md is rewritten only once mkdirSync runs for entry 2.
        const stored = new VaultStore(db).getSync(id)!;
        if (fs.readFileSync(note, "utf8") === stored.edits[0]!.content) {
          saved = true;
          fs.writeFileSync(second, "Obsidian concurrent save");
        }
      }
      return res;
    });
    try {
      await expect(service.applySync(id)).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(second, "utf8")).toBe("Obsidian concurrent save");
    expect(fs.readFileSync(note)).toEqual(original);
  });

  it("skips a large note without hiding smaller subsequent notes from the prompt", async () => {
    write(path.join(subpath, "big.md"), "B".repeat(22_000));
    write(path.join(subpath, "small.md"), "Small note fits");
    await propose();
    expect(calls[0]?.prompt).toContain("Small note fits");
  });

  it("removes newly created mapped project folders on undo", async () => {
    const freshSubpath = "Projects/Demo";
    repo.updateWorkspaceVaultSubpath(workspaceId, freshSubpath);
    response = { summary: "Create", edits: [{ action: "create", relPath: "Note.md", summary: "Add", content: "Hello" }] };
    const { id } = await propose();
    await service.applySync(id);
    expect(fs.existsSync(path.join(root, freshSubpath, "Note.md"))).toBe(true);
    await service.undoSync(id);
    expect(fs.existsSync(path.join(root, "Projects"))).toBe(false);
  });

  if (process.platform !== "win32") {
    it("preserves owner-only permissions across apply and undo on POSIX", async () => {
      fs.chmodSync(note, 0o600);
      const { id } = await propose();
      await service.applySync(id);
      expect(fs.statSync(note).mode & 0o777).toBe(0o600);
      await service.undoSync(id);
      expect(fs.statSync(note).mode & 0o777).toBe(0o600);
    });
  }

  it("rechecks vault configuration when a queued proposal starts", async () => {
    const origRunProcess = core.runProcess;
    let releaseFirst!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const spy = vi.spyOn(core, "runProcess").mockImplementationOnce(async (cmd, args, opts) => {
      markStarted();
      await gate;
      return origRunProcess(cmd, args, opts);
    });
    const first = propose();
    const second = propose();
    try {
      await started;
      await service.updateConfig({ rootPath: null });
    } finally {
      releaseFirst();
      spy.mockRestore();
    }
    await first;
    await expect(second).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("revalidates the proposal after redaction expands the summary", async () => {
    response = { ...proposal, summary: "x".repeat(493) + "token=x" };
    await expect(propose()).rejects.toMatchObject({
      code: "BAD_REQUEST", message: "Scrubbed vault proposal exceeded size or format limits."
    });
    expect(service.listSyncs(workspaceId)[0]).toMatchObject({ status: "failed", edits: [] });
  });

  it("includes Markdown notes but skips oversized and deeply nested files", async () => {
    write(path.join(subpath, "extra.markdown"), "Included");
    write(path.join(subpath, "large.md"), "Oversized".padEnd(128 * 1024 + 1));
    write(path.join(subpath, "a/b/c/d/e/deep.md"), "Too deep");
    await propose();
    expect(calls[0]?.prompt).toContain("Included");
    expect(calls[0]?.prompt).not.toMatch(/Oversized|Too deep/);
  });

  it("deduplicates automatic settlement across transitions and restarts but allows explicit proposals", async () => {
    await service.updateConfig({ autoQueueOnDone: true });
    const task = repo.createTask({ workspaceId, prompt: "Document feature" });
    service.handleTaskSettled({ ...task, status: "ready_to_merge" });
    service.handleTaskSettled({ ...task, status: "done" });
    await vi.waitFor(() => expect(service.isActive).toBe(false), { timeout: 5000 });
    expect(calls).toHaveLength(1);
    await reopen();
    service.handleTaskSettled({ ...task, status: "done" });
    await service.proposeForTask(workspaceId, { taskId: task.id });
    expect(calls).toHaveLength(2);
  });

  it("serializes partial config patches even after a failed patch", async () => {
    await expect(service.updateConfig({ sharedFolders: [".git"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await Promise.all([service.updateConfig({ autoQueueOnDone: true }), service.updateConfig({ commitChanges: false })]);
    expect(service.getConfig()).toMatchObject({ autoQueueOnDone: true, commitChanges: false });
  });

  it("keeps private paths out of sync records and rejects discard during apply", async () => {
    const preview = await propose();
    const store = new VaultStore(db);
    expect(store.claimForApply(preview.id)?.status).toBe("applying");
    expect(() => service.discardSync(preview.id)).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    store.updateSync(preview.id, { status: "pending_review" });
    const applied = await service.applySync(preview.id);
    for (const record of [preview, applied, ...events.flatMap(e => e.kind === "vault.sync.updated" ? [e.sync] : [])]) {
      expect(record).not.toHaveProperty("vaultRoot");
      expect(record).not.toHaveProperty("snapshotPath");
    }
  });

  it("preserves unrelated dirty bytes and the staged index through emoji preview, apply and undo", async () => {
    const daily = "daily/today.md";
    const staged = "knowledge/staged.md";
    write(daily, "Yesterday");
    write(staged, "Old");
    initGit();
    const head = git("rev-parse", "HEAD");
    const dirtyBytes = Buffer.from("Today\r\n");
    const stagedBytes = Buffer.from("Staged 🏰\n");
    const dirtyFile = write(daily, dirtyBytes);
    const stagedFile = write(staged, stagedBytes);
    git("add", staged);
    const status = git("status", "--porcelain=v1", "--", daily, staged);
    expect(status).toBe(" M daily/today.md\nM  knowledge/staged.md\n");
    const index = git("ls-files", "--stage", "--", daily, staged);
    const checkUnrelated = () => {
      expect(fs.readFileSync(dirtyFile)).toEqual(dirtyBytes);
      expect(fs.readFileSync(stagedFile)).toEqual(stagedBytes);
      expect(git("status", "--porcelain=v1", "--", daily, staged)).toBe(status);
      expect(git("ls-files", "--stage", "--", daily, staged)).toBe(index);
    };

    const preview = await propose();
    expect(preview.status).toBe("pending_review");
    expect(fs.readFileSync(note)).toEqual(original);
    checkUnrelated();
    const applied = await service.applySync(preview.id);
    expect(applied.commitSha).toBe(git("rev-parse", "HEAD").trim());
    expect(git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD", "--", daily, staged)).toBe("");
    expect(fs.readFileSync(note, "utf8")).toBe(edit.content);
    checkUnrelated();
    expect((await service.undoSync(preview.id)).status).toBe("undone");
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(fs.readFileSync(note)).toEqual(original);
    checkUnrelated();
  });

  it("checks every target before applying or undoing and keeps external edits and Git intact", async () => {
    initGit();
    const created = path.join(root, subpath, "new.md");
    response = { ...proposal, edits: [{ ...edit, action: "create", relPath: "new.md" }, edit] };
    const preview = await propose();
    fs.writeFileSync(note, "Obsidian before");
    await expect(service.applySync(preview.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(fs.existsSync(created)).toBe(false);
    expect(fs.readFileSync(note, "utf8")).toBe("Obsidian before");
    fs.writeFileSync(note, original);
    await service.applySync(preview.id);
    fs.writeFileSync(note, "Obsidian after");
    const head = git("rev-parse", "HEAD");
    const status = git("status", "--porcelain");
    await expect(service.undoSync(preview.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain")).toBe(status);
    expect(fs.readFileSync(note, "utf8")).toBe("Obsidian after");
    expect(fs.readFileSync(created, "utf8")).toBe(edit.content);
  });

  it("restores bytes and reports a notice without rewinding a newer commit", async () => {
    initGit();
    const { id } = await propose();
    await service.applySync(id);
    write("later.md", "Later");
    git("add", "later.md");
    git("commit", "-qm", "Later");
    const history = git("log", "--format=%H");
    expect((await service.undoSync(id)).undoNotice).toBeTruthy();
    expect(git("log", "--format=%H")).toBe(history);
    expect(fs.readFileSync(note)).toEqual(original);
  });

  it("reopens pending and applied records in a non-Git vault and prunes only created folders", async () => {
    const existing = path.join(root, subpath, "existing");
    fs.mkdirSync(existing);
    response = { ...proposal, edits: [edit, { ...edit, action: "create", relPath: "existing/nested/new.md" }] };
    const { id } = await propose();
    await reopen();
    expect(service.listSyncs(workspaceId)[0]?.status).toBe("pending_review");
    expect(await service.applySync(id)).toMatchObject({ status: "applied", commitSha: null });
    const snapshot = path.join(dir, "data", "vault-snapshots", id + ".json");
    if (process.platform !== "win32") expect(fs.statSync(snapshot).mode & 0o777).toBe(0o600);
    await reopen();
    expect(service.listSyncs(workspaceId)[0]?.status).toBe("applied");
    expect((await service.undoSync(id)).status).toBe("undone");
    expect(fs.readFileSync(note)).toEqual(original);
    expect(fs.readdirSync(existing)).toEqual([]);
    expect(fs.existsSync(snapshot)).toBe(false);
  });

  it("serializes concurrent proposals through completion", async () => {
    const first = propose();
    const second = propose();
    expect(service.isActive).toBe(true);
    await Promise.all([first, second]);
    expect(events.flatMap((e) => e.kind === "vault.sync.updated" ? [e.sync.status] : []))
      .toEqual(["running", "pending_review", "running", "pending_review"]);
    expect(service.isActive).toBe(false);
  });

  it("uses scrubbed task evidence and applies direct mode without re-entering the queue", async () => {
    const task = repo.createTask({ workspaceId, prompt: "Document feature sk-1234567890abcdef123456" });
    repo.createArtifact({
      taskId: task.id, kind: "evidence_bundle", title: "Checks",
      payload: { audit: { summary: "Verified AKIA1234567890ABCDEF" } }
    });
    const applied = await service.proposeForTask(workspaceId, { taskId: task.id, mode: "direct_undo" });
    expect(applied).toMatchObject({ taskId: task.id, status: "applied", commitSha: null });
    expect(calls[0]?.prompt).toContain("Document feature");
    expect(calls[0]?.prompt).toContain(task.status);
    expect(calls[0]?.prompt).toContain("Verified");
    expect(calls[0]?.prompt).not.toMatch(/sk-123|AKIA/);
    expect(fs.readFileSync(note, "utf8")).toBe(edit.content);
    await service.undoSync(applied.id);
    expect(fs.readFileSync(note)).toEqual(original);
  });

  it("rejects deletion and continues the queue without creating an empty commit", async () => {
    initGit();
    const head = git("rev-parse", "HEAD");
    response = { ...proposal, edits: [{ ...edit, action: "delete" }] };
    await expect(propose()).rejects.toThrow();
    expect(service.listSyncs(workspaceId)[0]?.status).toBe("failed");
    response = { ...proposal, edits: [] };
    const result = await service.proposeForTask(workspaceId, { mode: "direct_undo" });
    expect(result).toMatchObject({ status: "applied", commitSha: null });
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(fs.readFileSync(note)).toEqual(original);
  });

  it("scrubs only secrets in the prompt and proposal and uses read-only CLI settings", async () => {
    const prose = "Contact dev@example.org about /home/dev/project/note.md";
    const secret = "sk-1234567890abcdef123456";
    const key = "AKIA1234567890ABCDEF";
    const text = `${prose} ${secret} ${key}`;
    fs.writeFileSync(note, text);
    write(path.join(subpath, ".trash", "hidden.md"), "hidden note");
    response = { summary: text, edits: [{ ...edit, summary: text, content: text }] };
    const result = await propose();
    expect(calls[0]?.readOnly).toBe(true);
    expect(calls[0]?.prompt).not.toContain("hidden note");
    for (const name of [".git", ".trash", ".obsidian"]) expect(settings[0]).toContain(name + "/**");
    for (const value of [calls[0]?.prompt, result.summary, result.edits[0]?.summary, result.edits[0]?.content]) {
      expect(value).toContain(prose);
      expect(value).not.toContain(secret);
      expect(value).not.toContain(key);
    }
  });

  it("rejects forbidden folders and duplicate paths, then allows discard of a valid preview", async () => {
    await expect(service.updateConfig({ sharedFolders: [".obsidian"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    response = { ...proposal, edits: [edit, edit] };
    await expect(propose()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    response = proposal;
    const { id } = await propose();
    expect(service.discardSync(id).status).toBe("discarded");
    await expect(service.applySync(id)).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
