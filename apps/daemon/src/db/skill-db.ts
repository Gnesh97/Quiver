import type { CliSkill, SkillInstallRequest, SkillRef, SkillScope } from "@acp/shared";
import { skillKey } from "@acp/shared";
import type Database from "better-sqlite3";

/** A skill as a task or run holds it: the hash names the frozen copy. */
export interface SkillPin {
  scope: SkillScope;
  name: string;
  hash: string;
}

export interface RunSkill extends SkillPin {
  selected: boolean;
}

export interface CliSkillChoice {
  choice: CliSkill["choice"];
  backupPath: string | null;
  /** The links that were removed when the skill was moved, so that they can be put back. */
  links: string[];
}

interface InstallRow {
  id: string;
  workspace_id: string | null;
  chat_session_id: string | null;
  source_url: string;
  status: SkillInstallRequest["status"];
  payload_json: string;
  created_at: string;
}

type InstallPayload = Pick<SkillInstallRequest, "commit" | "name" | "description" | "preview" | "files" | "hasScripts"> & { hash: string };

function mapInstall(r: InstallRow): SkillInstallRequest {
  const { hash: _hash, ...shown } = JSON.parse(r.payload_json) as InstallPayload;
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    chatSessionId: r.chat_session_id,
    sourceUrl: r.source_url,
    status: r.status,
    ...shown,
    createdAt: r.created_at
  };
}

/** Skill choices, approvals, frozen task and run lists, and install requests. */
export class SkillDb {
  constructor(private readonly db: Database.Database) {}

  /** A project skill's switch holds in that project only; every other one holds everywhere. */
  setEnabled(ref: SkillRef, workspaceId: string | null, enabled: boolean): void {
    if (ref.scope === "project" && !workspaceId) throw new Error("A project skill needs a project.");
    this.db
      .prepare(
        `INSERT INTO skill_prefs (scope, workspace_id, name, enabled) VALUES (?, ?, ?, ?)
         ON CONFLICT(scope, workspace_id, name) DO UPDATE SET enabled = excluded.enabled`
      )
      .run(ref.scope, ref.scope === "project" ? workspaceId : "", ref.name, enabled ? 1 : 0);
  }

  /** The skills that are switched off for this project, as `skillKey` values. */
  disabledKeys(workspaceId: string | null): Set<string> {
    const rows = this.db
      .prepare("SELECT scope, name FROM skill_prefs WHERE enabled = 0 AND workspace_id IN ('', ?)")
      .all(workspaceId ?? "") as SkillRef[];
    return new Set(rows.map(skillKey));
  }

  trust(workspaceId: string, name: string, hash: string): void {
    this.db.prepare("INSERT OR IGNORE INTO skill_trust (workspace_id, name, hash) VALUES (?, ?, ?)")
      .run(workspaceId, name, hash);
  }

  isTrusted(workspaceId: string, name: string, hash: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM skill_trust WHERE workspace_id = ? AND name = ? AND hash = ?")
      .get(workspaceId, name, hash));
  }

  choice(realPath: string): CliSkillChoice | null {
    const row = this.db
      .prepare("SELECT choice, backup_path AS backupPath, links_json AS linksJson FROM cli_skill_choices WHERE real_path = ?")
      .get(realPath) as { choice: CliSkill["choice"]; backupPath: string | null; linksJson: string } | undefined;
    return row ? { choice: row.choice, backupPath: row.backupPath, links: JSON.parse(row.linksJson) as string[] } : null;
  }

  /** A backup path or link list that is not given is kept; `null` or `[]` forgets it. */
  setChoice(realPath: string, value: { choice: CliSkill["choice"]; backupPath?: string | null; links?: string[] }): void {
    const old = this.choice(realPath);
    this.db
      .prepare(
        `INSERT INTO cli_skill_choices (real_path, choice, backup_path, links_json) VALUES (?, ?, ?, ?)
         ON CONFLICT(real_path) DO UPDATE SET
           choice = excluded.choice, backup_path = excluded.backup_path, links_json = excluded.links_json`
      )
      .run(
        realPath,
        value.choice,
        value.backupPath === undefined ? (old?.backupPath ?? null) : value.backupPath,
        JSON.stringify(value.links ?? old?.links ?? [])
      );
  }

  /** Every recorded choice, so that a skill that was moved away can still be listed. */
  listChoices(): Array<CliSkillChoice & { realPath: string }> {
    const rows = this.db.prepare("SELECT real_path AS realPath FROM cli_skill_choices ORDER BY real_path")
      .all() as { realPath: string }[];
    return rows.map(({ realPath }) => ({ realPath, ...this.choice(realPath)! }));
  }

  saveTaskSkills(taskId: string, skills: SkillPin[]): void {
    const insert = this.db.prepare("INSERT INTO task_skills (task_id, position, scope, name, hash) VALUES (?, ?, ?, ?, ?)");
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM task_skills WHERE task_id = ?").run(taskId);
      skills.forEach((skill, position) => insert.run(taskId, position, skill.scope, skill.name, skill.hash));
    })();
  }

  listTaskSkills(taskId: string): SkillPin[] {
    return this.db.prepare("SELECT scope, name, hash FROM task_skills WHERE task_id = ? ORDER BY position")
      .all(taskId) as SkillPin[];
  }

  saveRunSkills(runId: string, skills: RunSkill[]): void {
    const insert = this.db.prepare("INSERT INTO run_skills (run_id, scope, name, hash, selected) VALUES (?, ?, ?, ?, ?)");
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM run_skills WHERE run_id = ?").run(runId);
      for (const skill of skills) insert.run(runId, skill.scope, skill.name, skill.hash, skill.selected ? 1 : 0);
    })();
  }

  listRunSkills(runId: string): RunSkill[] {
    const rows = this.db.prepare("SELECT scope, name, hash, selected FROM run_skills WHERE run_id = ? ORDER BY rowid")
      .all(runId) as Array<SkillPin & { selected: number }>;
    return rows.map((row) => ({ ...row, selected: Boolean(row.selected) }));
  }

  /** `hash` is of the downloaded files, which must still be the same when the user approves them. */
  createInstall(input: Omit<SkillInstallRequest, "status" | "createdAt">, hash: string): SkillInstallRequest {
    const { id, workspaceId, chatSessionId, sourceUrl, commit, name, description, preview, files, hasScripts } = input;
    // A download can finish after its chat was deleted.
    if (chatSessionId && !this.db.prepare("SELECT 1 FROM chat_sessions WHERE id = ?").get(chatSessionId)) {
      throw Object.assign(new Error("Chat not found."), { code: "NOT_FOUND" });
    }
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO skill_installs (id, workspace_id, chat_session_id, source_url, status, payload_json, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(id, workspaceId, chatSessionId, sourceUrl, JSON.stringify({ commit, name, description, preview, files, hasScripts, hash }), createdAt);
    return { id, workspaceId, chatSessionId, sourceUrl, status: "pending", commit, name, description, preview, files, hasScripts, createdAt };
  }

  getInstall(id: string): SkillInstallRequest | null {
    const row = this.db.prepare("SELECT * FROM skill_installs WHERE id = ?").get(id) as InstallRow | undefined;
    return row ? mapInstall(row) : null;
  }

  installHash(id: string): string | null {
    const row = this.db.prepare("SELECT payload_json FROM skill_installs WHERE id = ?").get(id) as Pick<InstallRow, "payload_json"> | undefined;
    return row ? (JSON.parse(row.payload_json) as InstallPayload).hash : null;
  }

  listInstalls(status?: SkillInstallRequest["status"]): SkillInstallRequest[] {
    const rows = this.db
      .prepare("SELECT * FROM skill_installs WHERE @status IS NULL OR status = @status ORDER BY created_at, rowid")
      .all({ status: status ?? null }) as InstallRow[];
    return rows.map(mapInstall);
  }

  /** Null when the request is unknown or already finished, so that only one of two approvals wins. */
  finishInstall(id: string, status: "installed" | "dismissed"): SkillInstallRequest | null {
    const { changes } = this.db.prepare("UPDATE skill_installs SET status = ? WHERE id = ? AND status = 'pending'").run(status, id);
    return changes ? this.getInstall(id) : null;
  }
}
