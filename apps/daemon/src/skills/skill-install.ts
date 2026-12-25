import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SkillNameSchema, type SkillInstallRequest, type SkillRef, type WsServerMessage } from "@acp/shared";
import { fetchSkill, loadSkillDir, scrubSecretsAndPii } from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";
import { codedError, type SkillService } from "./skill-service.js";

export interface InstalledSkill {
  request: SkillInstallRequest;
  skill: SkillRef;
  /** The project has a new file now, and no task starts there until it is committed. */
  needsCommit: boolean;
}

const scrub = (text: string) => scrubSecretsAndPii(text).text;

/** Skills from a GitHub link: downloaded aside and shown, then put in place only when the user approves. */
export class SkillInstaller {
  constructor(private readonly deps: {
    repo: DaemonRepository;
    skills: SkillService;
    onBroadcast: (msg: WsServerMessage) => void;
  }) {}

  async propose(
    url: string,
    { workspaceId = null, chatSessionId = null }: { workspaceId?: string | null; chatSessionId?: string | null } = {}
  ): Promise<SkillInstallRequest> {
    const { repo } = this.deps;
    if (workspaceId && !repo.getWorkspace(workspaceId)) throw codedError("NOT_FOUND", "Project not found.");
    if (chatSessionId && repo.getChatSession(chatSessionId)?.workspaceId !== workspaceId) throw codedError("NOT_FOUND", "Chat not found.");
    const id = randomUUID();
    const dir = this.stagingDir(id);
    let request: SkillInstallRequest;
    try {
      await fetchSkill(url, dir);
      // Read once more, so that what is shown and the hash come from the same bytes.
      const { pkg, contents } = await loadSkillDir(dir);
      request = repo.skills.createInstall({
        id,
        workspaceId,
        chatSessionId,
        sourceUrl: scrub(url),
        name: SkillNameSchema.parse(pkg.name),
        description: scrub(pkg.description),
        preview: scrub(contents.get("SKILL.md")!.toString("utf8")),
        files: pkg.files.map((file) => ({ path: scrub(file.path), bytes: file.bytes })),
        hasScripts: pkg.hasScripts
      }, pkg.hash);
    } catch (err: unknown) {
      await this.removeStaging(id);
      throw codedError("BAD_REQUEST", err instanceof Error ? err.message : String(err));
    }
    this.publish(request);
    return request;
  }

  list(status?: SkillInstallRequest["status"]): SkillInstallRequest[] {
    return this.deps.repo.skills.listInstalls(status);
  }

  /** Installs the files that were downloaded for the preview; nothing is fetched again. */
  approve(id: string, scope: "global" | "project", { replace = false }: { replace?: boolean } = {}): Promise<InstalledSkill> {
    const { repo, skills } = this.deps;
    return skills.exclusive(async () => {
      const { workspaceId } = this.pending(id);
      const skill = await skills.placeDownload(this.stagingDir(id), repo.skills.installHash(id)!, scope, workspaceId, replace);
      const request = await this.settle(id, "installed");
      this.deps.onBroadcast({ kind: "skills.changed" });
      return { request, skill, needsCommit: scope === "project" };
    });
  }

  /** In the same queue as approvals, so that files that are being put in place are not removed. */
  dismiss(id: string): Promise<SkillInstallRequest> {
    return this.deps.skills.exclusive(async () => {
      this.pending(id);
      return this.settle(id, "dismissed");
    });
  }

  private pending(id: string): SkillInstallRequest {
    const request = this.deps.repo.skills.getInstall(id);
    if (!request) throw codedError("NOT_FOUND", "Install request not found.");
    if (request.status !== "pending") throw codedError("CONFLICT", `This request was already ${request.status}.`);
    return request;
  }

  private async settle(id: string, status: "installed" | "dismissed"): Promise<SkillInstallRequest> {
    const request = this.deps.repo.skills.finishInstall(id, status)!;
    await this.removeStaging(id);
    this.publish(request);
    return request;
  }

  private publish(request: SkillInstallRequest): void {
    this.deps.onBroadcast({ kind: "skill.install", request });
  }

  private stagingDir(id: string): string {
    return path.join(this.deps.skills.stagingRoot(), id);
  }

  /** What cannot be removed only takes up space. */
  private async removeStaging(id: string): Promise<void> {
    await fs.promises.rm(this.stagingDir(id), { recursive: true, force: true }).catch(() => {});
  }
}
