import { randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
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

/** Each request may hold 20 MB, and the user has to look at every one. */
const MAX_PENDING = 10;

/** Skills from a GitHub link: downloaded aside and shown, then put in place only when the user approves. */
export class SkillInstaller {
  /** The last files that were read and checked, so that showing many files does not hash them all each time. */
  private shown: { id: string; stamp: string; contents: Map<string, Buffer> } | null = null;
  /** Downloads that have no request yet, by link and chat. */
  private readonly downloads = new Map<string, Promise<SkillInstallRequest>>();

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
    const key = JSON.stringify([url, workspaceId, chatSessionId]);
    const pending = this.list("pending");
    const known = this.downloads.get(key) ??
      pending.find((r) => r.sourceUrl === url && r.workspaceId === workspaceId && r.chatSessionId === chatSessionId);
    if (known) return known;
    if (pending.length + this.downloads.size >= MAX_PENDING) {
      throw codedError("CONFLICT", `${MAX_PENDING} skills already wait for approval. Approve or dismiss one of them first.`);
    }
    const download = this.download(key, url, workspaceId, chatSessionId);
    this.downloads.set(key, download);
    return download;
  }

  private async download(key: string, url: string, workspaceId: string | null, chatSessionId: string | null): Promise<SkillInstallRequest> {
    const id = randomUUID();
    const dir = this.stagingDir(id);
    let request: SkillInstallRequest;
    try {
      const { commit, hasScripts, hash } = await fetchSkill(url, dir);
      // Read once more, so that what is shown and the hash come from the same bytes.
      const { pkg, contents } = await loadSkillDir(dir);
      if (pkg.hash !== hash) throw new Error("The downloaded files have changed. Add the link again.");
      // Nothing from the package is masked: it holds no secret, and the user must see all that they approve.
      request = this.deps.repo.skills.createInstall({
        id,
        workspaceId,
        chatSessionId,
        sourceUrl: scrub(url),
        commit,
        name: SkillNameSchema.parse(pkg.name),
        description: pkg.description,
        preview: contents.get("SKILL.md")!.toString("utf8"),
        files: pkg.files,
        hasScripts
      }, pkg.hash);
    } catch (err: unknown) {
      await this.removeStaging(id);
      throw codedError("BAD_REQUEST", err instanceof Error ? err.message : String(err));
    } finally {
      this.downloads.delete(key);
    }
    this.publish(request);
    return request;
  }

  /** The text of one file of a pending request, if the download is still the one that would be installed. */
  async readFile(id: string, file: string): Promise<string> {
    const request = this.pending(id);
    if (!request.files.some((f) => f.path === file)) throw codedError("NOT_FOUND", "The skill has no such file.");
    const content = (await this.verified(request)).get(file)!;
    if (!isUtf8(content) || content.includes(0)) throw codedError("BAD_REQUEST", `${JSON.stringify(file)} is not text and cannot be shown.`);
    return content.toString("utf8");
  }

  /** The files of a request as downloaded. They are checked again once a size or a time on disk differs. */
  private async verified({ id, files }: SkillInstallRequest): Promise<Map<string, Buffer>> {
    const dir = this.stagingDir(id);
    const stamp = files.map(({ path: file }) => {
      try {
        const stat = fs.lstatSync(path.join(dir, ...file.split("/")), { bigint: true });
        return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      } catch {
        return "gone";
      }
    }).join(" ");
    if (this.shown?.id === id && this.shown.stamp === stamp) return this.shown.contents;
    const loaded = await loadSkillDir(dir).catch(() => null);
    if (!loaded || loaded.pkg.hash !== this.deps.repo.skills.installHash(id)) {
      throw codedError("CONFLICT", "The downloaded files are gone or have changed. Dismiss this request and add the link again.");
    }
    this.shown = { id, stamp, contents: loaded.contents };
    return loaded.contents;
  }

  /** For the start of the daemon: removes what a download or an approval that was cut off has left. */
  async removeOrphans(): Promise<void> {
    // Both are read before anything is awaited, so that no new download is taken for a leftover.
    const pending = new Set(this.list("pending").map((request) => request.id));
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.deps.skills.stagingRoot());
    } catch {
      // Nothing was ever downloaded.
    }
    for (const name of names) if (!pending.has(name)) await this.removeStaging(name);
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
    if (this.shown?.id === id) this.shown = null;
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
