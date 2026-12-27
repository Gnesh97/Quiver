import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  SpecDraftSchema,
  SpecReviewSchema,
  TaskProfileIdSchema,
  initialSelectionState,
  type AdapterContract,
  type ApproveSpecInput,
  type Artifact,
  type CreateSpecInput,
  type ModelTarget,
  type ProviderMembershipConfig,
  type SelectionState,
  type SpecPayload,
  type UpdateSelectionInput,
  type Workspace,
  type WsServerMessage
} from "@acp/shared";
import { buildCliSettingsPayload, getAdapter } from "@acp/adapters";
import { changeSelection, childEnv, loadAcpConfig, planDag, ProcessError, runProcess, scrubSecretsAndPii, WorktreeBootstrapManager } from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";
import { activated, pickModel, workerChoice } from "../orchestrator/model-choice.js";
import { codexEnv, type ProviderPool } from "../orchestrator/provider-pool.js";
import { daemonPrivatePaths, writePrivateJson } from "../orchestrator/run-orchestrator.js";
import { clampCliPrompt, parseCliJson, type JsonSchemaLike } from "../orchestrator/verification-gate.js";
import { quotaObserver } from "../quota/observer.js";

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
  '{"summary":string,"design":string,"acceptanceCriteria":[string, at least one],"affectedModules":[string]}',
  "Keep the reply under 8000 characters."
].join("\n");

const REVIEW_PROMPT = [
  "You are the skeptic and cost-risk reviewer. Challenge the draft spec for the request below without changing anything.",
  "List every contradiction and open objection, as well as every assumption, in `assumptions`.",
  "Set `redFlag` to true for an assumption the user must confirm or answer before work starts; approval is locked until they do. " +
    "Contradictions and objections are always red flags.",
  "Split the work into 1-8 tasks and give each task a disjoint `files` set where possible.",
  "`files` entries are plain file or directory paths relative to the repository root, never globs.",
  "Reply with JSON only:",
  '{"edgeCases":[string],"costRisks":[string],',
  '"assumptions":[{"id":string,"kind":"assumption"|"contradiction"|"objection","statement":string,"severity":"high"|"medium"|"low","redFlag":boolean,"rationale":string}],',
  '"finalSpec":string,',
  '"tasks":[{"key":string matching ^[a-z0-9-]{1,32}$,"title":string up to 200 chars,"prompt":string up to 4000 chars,"files":[string],"dependsOn":[task keys],',
  `"profile":${TaskProfileIdSchema.options.map((id) => `"${id}"`).join("|")}}]}`
].join("\n");

export class SpecEngine {
  private readonly resolveAdapter: (id: string) => AdapterContract;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly shutdown = new AbortController();
  private readonly bootstrapManager = new WorktreeBootstrapManager();

  constructor(private readonly deps: SpecEngineDeps) {
    this.resolveAdapter = deps.resolveAdapter ?? getAdapter;
  }

  get isActive(): boolean {
    return this.pending.size > 0;
  }

  start(workspace: Workspace, input: CreateSpecInput): Artifact {
    const selection = workerChoice(this.deps.repo, workspace.id, input.chatSessionId, input.selection);
    if (selection.mode === "pinned") this.deps.providerPool.validateSelection(selection);
    const request = scrub(input.request);
    const payload: SpecPayload = {
      status: "running", request, chatSessionId: input.chatSessionId ?? null, issueNumber: input.issue?.number ?? null,
      selectionState: initialSelectionState(selection),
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
    return this.save(specId, (payload) => {
      if (payload.status !== "awaiting_approval") throw codedError("CONFLICT", "Spec is not awaiting approval");
      const assumptions = payload.review?.assumptions ?? [];
      const ids = new Set(assumptions.map((a) => a.id));
      if (Object.keys(input.resolutions).some((id) => !ids.has(id))) throw codedError("CONFLICT", "Resolutions name an unknown assumption");
      const open = assumptions.filter((a) => a.redFlag && !input.resolutions[a.id]?.trim());
      if (open.length) throw codedError("CONFLICT", `Unresolved red flag assumptions: ${open.map((a) => a.id).join(", ")}`);
      return { ...payload, status: "approved", resolutions: scrubDeep(input.resolutions) };
    });
  }

  updateSelection(specId: string, input: UpdateSelectionInput): Artifact {
    return this.save(specId, (payload) => {
      if (payload.status === "awaiting_model") throw codedError("CONFLICT", "Continue the paused spec with a model selection.");
      const state = payload.selectionState ?? initialSelectionState();
      if (state.revision !== input.revision) throw codedError("CONFLICT", "The model selection has changed.");
      if (input.selection.mode === "pinned") this.deps.providerPool.validateSelection(input.selection);
      return { ...payload, selectionState: changeSelection(state, input.selection, payload.status === "running") };
    });
  }

  private specPayload(specId: string): SpecPayload {
    const artifact = this.deps.repo.getArtifact(specId);
    if (!artifact || artifact.kind !== "spec") throw codedError("NOT_FOUND", "Spec not found");
    return artifact.payload as SpecPayload;
  }

  private save(specId: string, update: (payload: SpecPayload) => SpecPayload): Artifact {
    const { repo } = this.deps;
    const artifact = repo.runInTransaction(() => repo.updateArtifactPayload(specId, update(this.specPayload(specId)))!);
    this.deps.onBroadcast?.({ kind: "artifact.updated", artifact });
    return artifact;
  }

  private applySelection(specId: string, state: SelectionState, next: SelectionState): void {
    if (next === state) return;
    this.save(specId, (payload) => {
      const latest = payload.selectionState ?? initialSelectionState();
      return { ...payload, selectionState: { ...next, revision: latest.revision + 1,
        nextSelection: latest.revision === state.revision ? null : latest.nextSelection } };
    });
  }

  // Mutates `payload` as it goes, so a failure keeps whatever the earlier pass produced.
  private async runPasses(specId: string, workspace: Workspace, payload: SpecPayload): Promise<void> {
    const pool = this.deps.providerPool;
    try {
      const state = payload.selectionState ?? initialSelectionState();
      const pick = pickModel(pool, state, "spec");
      if (pick.kind === "wait" || pick.kind === "pause") throw new Error("The chosen account is busy or has reached a limit.");
      const pinned = pick.kind === "ready" ? pick : null;
      const architect = pinned?.membership ?? pool.selectMembership();
      if (!architect) throw new Error("No eligible provider membership for the architect pass");
      payload.architectMembershipId = architect.id;
      const quotaIdentity = pinned ? pool.quotaIdentity(architect.id) : null;
      payload.draft = await this.runPass(architect, workspace.rootPath,
        [DRAFT_PROMPT, "Request:", payload.request].join("\n"), SpecDraftSchema,
        () => this.applySelection(specId, state, activated(state, pick)), pinned?.target);

      const reviewState = this.specPayload(specId).selectionState ?? initialSelectionState();
      const reviewPick = reviewState.nextSelection ? pickModel(pool, reviewState, "spec") : pick;
      if (reviewPick.kind === "wait" || reviewPick.kind === "pause") throw new Error("The chosen account is busy or has reached a limit.");
      const reviewTarget = reviewPick.kind === "ready" ? reviewPick.target : undefined;
      let skeptic = reviewTarget ? pool.getMembership(reviewTarget.accountId) : pool.selectMembership({ excludeIds: new Set([architect.id]) });
      if (!reviewState.nextSelection && pinned) {
        pool.validateSelection(reviewState.selection);
        if (!skeptic || skeptic.adapter !== architect.adapter || pool.quotaIdentity(skeptic.id) !== quotaIdentity) {
          throw new Error("The chosen account has changed since the architect pass.");
        }
      }
      if (!skeptic) {
        if (reviewTarget) throw new Error("The chosen account cannot start this pass.");
        const fallback = pool.selectMembership({ preferredId: architect.id });
        if (fallback?.id !== architect.id) throw new Error("No eligible provider membership for the review pass");
        skeptic = fallback;
        payload.sameMembershipFallback = true;
      }
      payload.skepticMembershipId = skeptic.id;
      const review = await this.runPass(skeptic, workspace.rootPath,
        [REVIEW_PROMPT, "Request:", payload.request, "Draft:", JSON.stringify(payload.draft)].join("\n"), SpecReviewSchema,
        () => this.applySelection(specId, reviewState, activated(reviewState, reviewPick)), reviewTarget);
      // One resolution must not unlock two red flags.
      if (new Set(review.assumptions.map((a) => a.id)).size !== review.assumptions.length) {
        throw new Error("Review has duplicate assumption ids");
      }
      payload.review = review;
      payload.plan = planDag(review.tasks);
      this.save(specId, (latest) => ({ ...payload, status: "awaiting_approval", selectionState: latest.selectionState }));
    } catch (err: unknown) {
      const message = scrub(err instanceof Error ? err.message : String(err)).slice(-2_000);
      this.save(specId, (latest) => ({ ...payload, status: "failed", plan: null, error: message || "Spec run failed", selectionState: latest.selectionState }));
    }
  }

  private async runPass<T>(
    membership: ProviderMembershipConfig,
    cwd: string,
    prompt: string,
    schema: JsonSchemaLike<T>,
    onSpawn: () => void,
    target?: ModelTarget
  ): Promise<T> {
    // Cutting it would hide the end of the draft from the reviewer.
    if (clampCliPrompt(prompt) !== prompt) throw new Error("The request and draft are too long to be reviewed completely. Ask for a smaller spec.");
    const adapter = this.resolveAdapter(membership.adapter);
    const pool = this.deps.providerPool;
    if (target && pool.checkTarget(target, "spec") !== "ready") throw new Error("The chosen account cannot start this pass.");
    const identity = pool.quotaIdentity(membership.id);
    pool.acquireSlot(membership.id);
    let settingsFile: string | undefined;
    try {
      const denied = this.bootstrapManager.collectDeniedAbsPaths(cwd, cwd, loadAcpConfig(cwd));
      const settings = buildCliSettingsPayload(adapter.id, [...daemonPrivatePaths(this.deps.dataDir), ...denied]);
      if (settings) {
        // The suffix lets startup reconciliation remove the file if the daemon crashes.
        settingsFile = path.join(this.deps.dataDir, "runs", `spec-${crypto.randomUUID().slice(0, 8)}-settings.json`);
        writePrivateJson(settingsFile, settings);
      }
      const command = adapter.buildCommand({ cwd, prompt, readOnly: true, settingsFile, model: target?.model, effort: target?.reasoningEffort });
      const env = childEnv(codexEnv(membership));
      delete env.CLAUDECODE;
      const quota = quotaObserver(pool, membership, adapter, identity);
      let threadId: string | null = null;
      const { stdout, stderr } = await runProcess(command.command === adapter.binary ? membership.binary : command.command, command.args, {
        cwd: command.cwd, env, timeoutMs: this.deps.timeoutMs ?? 300_000, signal: this.shutdown.signal, onSpawn,
        onLine: adapter.readQuota || membership.adapter === "codex-cli" ? (line, stream) => {
          const parsed = adapter.parseLine(line, stream);
          threadId ??= parsed.externalSessionId ?? null;
          quota.line(parsed.data);
        } : undefined
      }).finally(() => quota.close(threadId)).catch((err: unknown) => {
        if (!(err instanceof ProcessError)) throw err;
        // CLIs report errors on either stream. Scrub before slicing, or a secret cut in half would no longer match.
        const tails = [err.stdout, err.stderr].map((text) => scrub(text).trim().slice(-500)).filter(Boolean);
        throw new Error(`CLI execution error (${err.reason}): ${tails.join("\n")}`);
      });
      const parsed = parseCliJson(adapter, [stdout, stderr].filter(Boolean).join("\n"), schema);
      if (!parsed) throw new Error(`${membership.id} returned no JSON matching the spec schema`);
      return scrubDeep(parsed);
    } finally {
      if (settingsFile) fs.rmSync(settingsFile, { force: true });
      pool.releaseSlot(membership.id);
    }
  }
}
