import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "./connection.js";
import { runMigrations } from "./migrate.js";
import { DaemonRepository } from "./repository.js";

const tmpDirs: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];

afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function openTempDatabase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-skill-"));
  tmpDirs.push(dir);
  const db = openDatabase(path.join(dir, "acp.sqlite"));
  databases.push(db);
  return { dir, db };
}

function openStore() {
  const { dir, db } = openTempDatabase();
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const ws = repo.createWorkspace({ name: "demo", rootPath: dir });
  const task = repo.createTask({ workspaceId: ws.id, prompt: "First" });
  const run = repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: 1, logPath: "r.jsonl" });
  return { db, repo, ws, task, run, skills: repo.skills };
}

const count = (db: ReturnType<typeof openDatabase>, table: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("SkillDb", () => {
  it("blocks dispatch during chat deletion and detaches installs, including late downloads", () => {
    const { repo, ws, skills } = openStore();
    const chatSessionId = repo.createChatSession({ workspaceId: ws.id }).id;
    const input = { workspaceId: ws.id, chatSessionId };
    const install = (id: string) => skills.createInstall({
      ...input, id, sourceUrl: "https://github.com/o/r/tree/main/s", commit: "c".repeat(40),
      name: "s", description: "d", preview: "# s", files: [], hasScripts: false
    }, "hash");
    install("before");
    repo.beginChatDeletion(chatSessionId);
    expect(() => repo.createTask({ ...input, prompt: "late" })).toThrow(/delet/i);
    repo.deleteRows([], chatSessionId);
    repo.endChatDeletion(chatSessionId);
    expect(skills.getInstall("before")?.chatSessionId).toBeNull();
    expect(() => install("after")).toThrow(/chat/i);
  });

  it("keeps tasks referenced by dependencies or a spec", () => {
    const { repo, ws, task } = openStore();
    const child = repo.createTask({ workspaceId: ws.id, prompt: "child", dependsOn: [task.id], specArtifactId: "plan" });
    expect(() => repo.deleteRows([task.id])).toThrow(/depends/i);
    expect(() => repo.deleteRows([child.id])).toThrow(/spec/i);
    expect(repo.listTasks()).toHaveLength(2);
  });

  it("migrates 012 to the current schema and keeps the tasks", () => {
    const { dir, db } = openTempDatabase();
    const migrations = new URL("./migrations/", import.meta.url);
    for (const file of fs.readdirSync(migrations).sort().filter((name) => Number(name.split("_")[0]) <= 12)) {
      db.exec(fs.readFileSync(new URL(file, migrations), "utf8"));
    }
    db.pragma("user_version = 12");
    const now = "2026-12-25T06:00:00.000Z";
    db.prepare("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("ws-old", "Old", dir, now, now);
    db.prepare("INSERT INTO tasks (id, workspace_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("task-old", "ws-old", "Old task", "done", now, now);
    const before = db.prepare("SELECT * FROM tasks WHERE id = ?").get("task-old");

    runMigrations(db);
    runMigrations(db);

    expect(db.pragma("user_version", { simple: true })).toBe(27);
    expect(db.prepare("SELECT * FROM tasks WHERE id = ?").get("task-old")).toEqual({ ...(before as object),
      selection_state_json: null, continuation_json: null, dispatch_turn_id: null, dispatch_key: null, queued_start_json: null, permission_mode: "auto_edit", failure_json: null, ran_with_json: null, denied_json: null, pr_head_branch: null, pr_head_oid: null, pr_published_oid: null, archived_at: null, base_branch: "main" });
    expect(new DaemonRepository(db).skills.listTaskSkills("task-old")).toEqual([]);
  });

  it("drops a task's skills with the task", () => {
    const { db, task, run, skills } = openStore();
    const first = { scope: "global" as const, name: "b-skill", hash: "h1" };
    const second = { scope: "builtin" as const, name: "a-skill", hash: "h2" };
    skills.saveTaskSkills(task.id, [second]);
    skills.saveTaskSkills(task.id, [first, second]);
    skills.saveRunSkills(run.id, [{ ...first, selected: true }, { ...second, selected: false }]);
    expect(skills.listTaskSkills(task.id)).toEqual([first, second]);
    expect(skills.listRunSkills(run.id)).toEqual([{ ...first, selected: true }, { ...second, selected: false }]);

    db.prepare("DELETE FROM tasks WHERE id = ?").run(task.id);

    expect(count(db, "task_skills")).toBe(0);
    expect(count(db, "run_skills")).toBe(0);
  });

  it("an approval is for one content hash", () => {
    const { ws, skills } = openStore();
    skills.trust(ws.id, "deploy", "h1");
    skills.trust(ws.id, "deploy", "h1");
    expect(skills.isTrusted(ws.id, "deploy", "h1")).toBe(true);
    expect(skills.isTrusted(ws.id, "deploy", "h2")).toBe(false);
    expect(skills.isTrusted(ws.id, "other", "h1")).toBe(false);
    expect(skills.isTrusted("ws-other", "deploy", "h1")).toBe(false);
  });

  it("keeps a project's off switch inside that project", () => {
    const { ws, skills } = openStore();
    skills.setEnabled({ scope: "project", name: "deploy" }, ws.id, false);
    skills.setEnabled({ scope: "global", name: "review" }, ws.id, false);
    expect(skills.disabledKeys(ws.id)).toEqual(new Set(["project:deploy", "global:review"]));
    expect(skills.disabledKeys("ws-other")).toEqual(new Set(["global:review"]));
    skills.setEnabled({ scope: "global", name: "review" }, null, true);
    expect(skills.disabledKeys(ws.id)).toEqual(new Set(["project:deploy"]));
    expect(() => skills.setEnabled({ scope: "project", name: "deploy" }, null, true)).toThrow();
  });

  it("remembers the choice for a CLI's skill", () => {
    const { skills } = openStore();
    expect(skills.choice("/home/u/.claude/skills/x")).toBeNull();
    skills.setChoice("/home/u/.claude/skills/x", { choice: "moved", backupPath: "/data/b/x", links: ["/home/u/l"] });
    expect(skills.choice("/home/u/.claude/skills/x")).toEqual({ choice: "moved", backupPath: "/data/b/x", links: ["/home/u/l"] });
    skills.setChoice("/home/u/.claude/skills/x", { choice: "keep" });
    expect(skills.choice("/home/u/.claude/skills/x")).toEqual({ choice: "keep", backupPath: "/data/b/x", links: ["/home/u/l"] });
    expect(skills.listChoices()).toEqual([
      { realPath: "/home/u/.claude/skills/x", choice: "keep", backupPath: "/data/b/x", links: ["/home/u/l"] }
    ]);
    skills.setChoice("/home/u/.claude/skills/x", { choice: "pending", backupPath: null, links: [] });
    expect(skills.choice("/home/u/.claude/skills/x")).toEqual({ choice: "pending", backupPath: null, links: [] });
  });

  it("finishes an install request once", () => {
    const { ws, skills } = openStore();
    const created = skills.createInstall({
      id: "inst-1", workspaceId: ws.id, chatSessionId: null, sourceUrl: "https://github.com/o/r/tree/main/s", commit: "c".repeat(40),
      name: "s", description: "d", preview: "# s", files: [{ path: "SKILL.md", bytes: 3 }], hasScripts: false
    }, "hash-1");
    expect(created).toMatchObject({ status: "pending", commit: "c".repeat(40) });
    expect(skills.getInstall("inst-1")).toEqual(created);
    expect(skills.installHash("inst-1")).toBe("hash-1");
    expect(skills.listInstalls("pending")).toEqual([created]);
    expect(skills.finishInstall("inst-1", "dismissed")).toEqual({ ...created, status: "dismissed" });
    expect(skills.finishInstall("inst-1", "installed")).toBeNull();
    expect(skills.listInstalls("pending")).toEqual([]);
    expect(skills.listInstalls()).toEqual([{ ...created, status: "dismissed" }]);
    expect(skills.getInstall("nope")).toBeNull();
  });
});
