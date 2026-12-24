import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  SpecDraftSchema,
  SpecReviewSchema,
  TaskProfileIdSchema,
  type AdapterContract,
  type ApproveSpecInput,
  type Artifact,
  type CreateSpecInput,
  type ProviderMembershipConfig,
  type SpecPayload,
  type Workspace,
  type WsServerMessage
} from "@acp/shared";
import { buildCliSettingsPayload, getAdapter } from "@acp/adapters";
import { killProcessTree, loadAcpConfig, planDag, scrubSecretsAndPii, spawnProcess, WorktreeBootstrapManager } from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";
import type { ProviderPool } from "../orchestrator/provider-pool.js";
import { daemonPrivatePaths, writePrivateJson } from "../orchestrator/run-orchestrator.js";
import { clampCliPrompt, parseCliJson, type JsonSchemaLike } from "../orchestrator/verification-gate.js";

// stream-json output includes every file the CLI read, so it is far larger than the answer.
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export interface SpecEngineDeps {
  repo: DaemonRepository;
  providerPool: ProviderPool;
  dataDir: string;
  resolveAdapter?: (id: string) => AdapterContract;
  onBroadcast?: (msg: WsServerMessage) => void;
  timeoutMs?: number;
}

const scrub = (text: string) => scrubSecretsAndPii(text).text;

// Scrubs string values only; scrubbing serialized JSON could eat its quotes.
function scrubDeep<T>(value: T): T {
  if (typeof value === "string") return scrub(value) as T;
  if (Array.isArray(value)) return value.map(scrubDeep) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubDeep(item)])) as T;
  }
  return value;
}

const codedError = (code: "NOT_FOUND" | "CONFLICT", message: string) => Object.assign(new Error(message), { code });

const DRAFT_PROMPT = [
  "You are the architect. Read this repository without changing anything and draft a spec for the request below.",
  "Reply with JSON only:",
  '{"summary":string,"design":string,"acceptanceCriteria":[string, at least one],"affectedModules":[string]}'
].join("\n");

const REVIEW_PROMPT = [
  "You are the skeptic and cost-risk reviewer. Challenge the draft spec for the request below without changing anything.",
  "List every contradiction and open objection, as well as every assumption, in `assumptions`.",
  "Split the work into 1-8 tasks and give each task a disjoint `files` set where possible.",
  "`files` entries are plain file or directory paths relative to the repository root, never globs.",
  "Reply with JSON only:",
  '{"edgeCases":[string],"costRisks":[string],',
  '"assumptions":[{"id":string,"kind":"assumption"|"contradiction"|"objection","statement":string,"severity":"high"|"medium"|"low","redFlag":boolean,"rationale":string}],',
  '"finalSpec":string,',
  '"tasks":[{"key":string matching ^[a-z0-9-]{1,32}$,"title":string up to 200 chars,"prompt":string up to 4000 chars,"files":[string],"dependsOn":[task keys],',
  `"profile":${TaskProfileIdSchema.options.map((id) => `"${id}"`).join("|")}}]}`
].join("\n");

// Resolves with the CLI's output. Abort, timeout and overflow kill the whole process tree,
// which execFile's own `signal`/`timeout` would not (they end only the direct child).
function runCli(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal: AbortSignal }
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(new Error("Spec run stopped: the daemon is shutting down"));
    const child = spawnProcess(command, args, { cwd: opts.cwd, env: opts.env });
    let stdout = "";
    let stderr = "";
    let failure: string | null = null;

    const kill = (reason: string) => {
      if (failure) return;
      failure = reason;
      const release = () => {
        // A grandchild that outlived its parent can still hold the pipes open.
        child.stdout?.destroy();
        child.stderr?.destroy();
      };
      killProcessTree(child.pid ?? 0).then(release, (err: unknown) => {
        console.error("[acp-daemon] spec CLI kill failed:", err);
        release();
      });
    };
    const onAbort = () => kill("stopped: the daemon is shutting down");
    const timer = setTimeout(() => kill("timeout"), opts.timeoutMs);
    opts.signal.addEventListener("abort", onAbort, { once: true });

    const collect = (append: (text: string) => void) => (text: string) => {
      append(text);
      if (stdout.length + stderr.length > MAX_OUTPUT_BYTES) kill("output too large");
    };
    child.stdout?.setEncoding("utf8").on("data", collect((text) => (stdout += text)));
    child.stderr?.setEncoding("utf8").on("data", collect((text) => (stderr += text)));
    child.on("error", (err: NodeJS.ErrnoException) => (failure ??= err.code ?? err.message));
    child.once("close", (code) => {
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
      if (!failure && code === 0) return resolve([stdout, stderr].filter(Boolean).join("\n"));
      // Scrub before slicing, or a secret cut in half would no longer match.
      reject(new Error(`CLI execution error (${failure ?? code}): ${scrub(stderr).slice(-500)}`));
    });
  });
}

export class SpecEngine {
  private readonly resolveAdapter: (id: string) => AdapterContract;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly shutdown = new AbortController();
  private readonly bootstrapManager = new WorktreeBootstrapManager();

  constructor(private readonly deps: SpecEngineDeps) {
    this.resolveAdapter = deps.resolveAdapter ?? getAdapter;
  }

  start(workspace: Workspace, input: CreateSpecInput): Artifact {
    const request = scrub(input.request);
    const payload: SpecPayload = {
      status: "running", request, chatSessionId: input.chatSessionId ?? null,
      draft: null, review: null, plan: null, resolutions: {}, taskIds: {},
      architectMembershipId: null, skepticMembershipId: null, sameMembershipFallback: false, error: null
    };
    const artifact = this.deps.repo.createArtifact({
      taskId: null, workspaceId: workspace.id, kind: "spec", title: request.slice(0, 200), payload
    });
    this.deps.onBroadcast?.({ kind: "artifact.updated", artifact });
    const running = this.runPasses(artifact.id, workspace, { ...payload })
      .catch((err: unknown) => console.error("[acp-daemon] spec run failed:", err))
      .finally(() => this.pending.delete(artifact.id));
    this.pending.set(artifact.id, running);
    return artifact;
  }

  async whenSettled(specId: string): Promise<void> {
    await this.pending.get(specId);
  }

  async stop(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled([...this.pending.values()]);
  }

  approve(specId: string, input: ApproveSpecInput): Artifact {
    const artifact = this.deps.repo.getArtifact(specId);
    if (!artifact || artifact.kind !== "spec") throw codedError("NOT_FOUND", "Spec not found");
    const payload = artifact.payload as SpecPayload;
    if (payload.status !== "awaiting_approval") throw codedError("CONFLICT", "Spec is not awaiting approval");
    const assumptions = payload.review?.assumptions ?? [];
    const ids = new Set(assumptions.map((a) => a.id));
    if (Object.keys(input.resolutions).some((id) => !ids.has(id))) throw codedError("CONFLICT", "Resolutions name an unknown assumption");
    const open = assumptions.filter((a) => a.redFlag && !input.resolutions[a.id]?.trim());
    if (open.length) throw codedError("CONFLICT", `Unresolved red flag assumptions: ${open.map((a) => a.id).join(", ")}`);
    return this.save(specId, { ...payload, status: "approved", resolutions: scrubDeep(input.resolutions) });
  }

  private save(specId: string, payload: SpecPayload): Artifact {
    const artifact = this.deps.repo.updateArtifactPayload(specId, payload)!;
    this.deps.onBroadcast?.({ kind: "artifact.updated", artifact });
    return artifact;
  }

  // Mutates `payload` as it goes, so a failure keeps whatever the earlier pass produced.
  private async runPasses(specId: string, workspace: Workspace, payload: SpecPayload): Promise<void> {
    const pool = this.deps.providerPool;
    try {
      const architect = pool.selectMembership();
      if (!architect) throw new Error("No eligible provider membership for the architect pass");
      payload.architectMembershipId = architect.id;
      payload.draft = await this.runPass(architect, workspace.rootPath,
        [DRAFT_PROMPT, "Request:", payload.request].join("\n"), SpecDraftSchema);

      let skeptic = pool.selectMembership({ excludeIds: new Set([architect.id]) });
      if (!skeptic) {
        const fallback = pool.selectMembership({ preferredId: architect.id });
        if (fallback?.id !== architect.id) throw new Error("No eligible provider membership for the review pass");
        skeptic = fallback;
        payload.sameMembershipFallback = true;
      }
      payload.skepticMembershipId = skeptic.id;
      const review = await this.runPass(skeptic, workspace.rootPath,
        [REVIEW_PROMPT, "Request:", payload.request, "Draft:", JSON.stringify(payload.draft)].join("\n"), SpecReviewSchema);
      // One resolution must not unlock two red flags.
      if (new Set(review.assumptions.map((a) => a.id)).size !== review.assumptions.length) {
        throw new Error("Review has duplicate assumption ids");
      }
      payload.review = review;
      payload.plan = planDag(review.tasks);
      this.save(specId, { ...payload, status: "awaiting_approval" });
    } catch (err: unknown) {
      const message = scrub(err instanceof Error ? err.message : String(err)).slice(-2_000);
      this.save(specId, { ...payload, status: "failed", plan: null, error: message || "Spec run failed" });
    }
  }

  private async runPass<T>(
    membership: ProviderMembershipConfig,
    cwd: string,
    prompt: string,
    schema: JsonSchemaLike<T>
  ): Promise<T> {
    const adapter = this.resolveAdapter(membership.adapter);
    this.deps.providerPool.acquireSlot(membership.id);
    let settingsFile: string | undefined;
    try {
      const denied = this.bootstrapManager.collectDeniedAbsPaths(cwd, cwd, loadAcpConfig(cwd));
      const settings = buildCliSettingsPayload(adapter.id, [...daemonPrivatePaths(this.deps.dataDir), ...denied]);
      if (settings) {
        // The suffix lets startup reconciliation remove the file if the daemon crashes.
        settingsFile = path.join(this.deps.dataDir, "runs", `spec-${crypto.randomUUID().slice(0, 8)}-settings.json`);
        writePrivateJson(settingsFile, settings);
      }
      const command = adapter.buildCommand({ cwd, prompt: clampCliPrompt(prompt), readOnly: true, settingsFile });
      const env = { ...process.env };
      delete env.CLAUDECODE;
      const output = await runCli(command.command === adapter.binary ? membership.binary : command.command, command.args, {
        cwd: command.cwd, env, timeoutMs: this.deps.timeoutMs ?? 300_000, signal: this.shutdown.signal
      });
      const parsed = parseCliJson(adapter, output, schema);
      if (!parsed) throw new Error(`${membership.id} returned no JSON matching the spec schema`);
      return scrubDeep(parsed);
    } finally {
      if (settingsFile) fs.rmSync(settingsFile, { force: true });
      this.deps.providerPool.releaseSlot(membership.id);
    }
  }
}
