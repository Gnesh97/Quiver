import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import {
  SpecDraftSchema,
  SpecReviewSchema,
  TaskProfileIdSchema,
  initialSelectionState,
  MAX_PROMPT_CHARS,
  promptCost,
  type AdapterContract,
  type ApproveSpecInput,
  type Artifact,
  type ContinueModelInput,
  type CreateSpecInput,
  type ModelTarget,
  type ProviderMembershipConfig,
  type SelectionState,
  type SpecPayload,
  type UpdateSelectionInput,
  type VaultConfig,
  type Workspace,
  type WsServerMessage
} from "@acp/shared";
import { buildCliSettingsPayload, getAdapter } from "@acp/adapters";
import {
  changeSelection, collectAttachedDeniedPaths, fitAttachedFoldersForArgv, formatAttachedFoldersPrompt, isProcessAlive, loadAcpConfig, MAX_ATTACHED_DIR_CHARS, planDag,
  ProcessError, processStartTime, resolveActiveAttachedFolders, resolveReadOnlyVaultFolders, runProcess, scrubSecretsAndPii, WorktreeBootstrapManager
} from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";
import { activated, pickModel, workerChoice } from "../orchestrator/model-choice.js";
import { accountEnv, type ProviderPool } from "../orchestrator/provider-pool.js";
import { daemonPrivatePaths, writePrivateJson } from "../orchestrator/run-orchestrator.js";
import { clampCliPrompt, parseCliJson, type JsonSchemaLike } from "../orchestrator/verification-gate.js";
import { quotaObserver } from "../quota/observer.js";

export interface SpecEngineDeps {
  repo: DaemonRepository;
  providerPool: ProviderPool;
  dataDir: string;
  configDir?: string;
  getVaultConfig?: () => VaultConfig;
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

type Pass = NonNullable<SpecPayload["pausedPass"]>;
type AccountBinding = { id: string; adapter: string; identity: string | null };
class AccountLimit extends Error {
  constructor(message: string, readonly modelScoped = false) {
    super(message);
  }
}
class PauseSpec extends Error {
  constructor(message: string, readonly attemptPid?: number) { super(message); }
}

const limitMessage = "The chosen account has reached a limit. Choose an available model to continue.";
const clearAttempt = ({ attemptPid: _pid, attemptStartedAt: _startedAt, ...payload }: SpecPayload) => payload;
const clearPause = ({ pauseId: _id, pausedPass: _pass, ...payload }: SpecPayload) => payload;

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
  private readonly pending = new Map<string, Promise<Artifact | void>>();
  private readonly shutdown = new AbortController();
  private readonly bootstrapManager = new WorktreeBootstrapManager();

  constructor(private readonly deps: SpecEngineDeps) {
    this.resolveAdapter = deps.resolveAdapter ?? getAdapter;
  }

  get isActive(): boolean {
    return this.pending.size > 0;
  }

  start(workspace: Workspace, input: CreateSpecInput): Artifact {
    if (input.chatSessionId && this.deps.repo.isChatBeingDeleted(input.chatSessionId)) {
      throw Object.assign(new Error("This chat is being deleted."), { code: "CONFLICT" });
    }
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
    const running = this.runPasses(artifact.id, workspace, "architect")
      .catch((err: unknown) => console.error("[acp-daemon] spec run failed:", err))
      .finally(() => this.pending.delete(artifact.id));
    this.pending.set(artifact.id, running);
    return artifact;
  }

  async continueSpec(specId: string, input: ContinueModelInput): Promise<Artifact> {
    const { repo, providerPool: pool } = this.deps;
    const artifact = repo.getArtifact(specId);
    if (!artifact || artifact.kind !== "spec") throw codedError("NOT_FOUND", "Spec not found");
    const workspace = repo.getWorkspace(artifact.workspaceId);
    if (!workspace) throw codedError("NOT_FOUND", "Workspace not found");
    if (this.shutdown.signal.aborted || this.pending.has(specId)) throw codedError("CONFLICT", "The spec cannot be continued right now.");

    const paused = artifact.payload as SpecPayload;
    const pass = paused.pausedPass;
    if (!pass || (pass === "skeptic" && !paused.draft)) throw codedError("CONFLICT", "The paused spec pass is unavailable.");
    const requested = { ...(paused.selectionState ?? initialSelectionState()), nextSelection: input.selection };
    // The status, pause and revision form the claim. Keep the action recoverable while the pass runs.
    this.save(specId, (payload) => {
      const state = payload.selectionState ?? initialSelectionState();
      if (payload.status !== "awaiting_model" || payload.pausedPass !== pass || payload.pauseId !== input.pauseId || state.revision !== input.revision) {
        throw codedError("CONFLICT", "This spec action has changed.");
      }
      if (payload.attemptPid !== undefined && isProcessAlive(payload.attemptPid)) {
        throw codedError("CONFLICT", `Check process ${payload.attemptPid} in your system monitor. If it belongs to this spec, end it, then select Continue again.`);
      }
      const pick = pickModel(pool, requested, "spec");
      if (pick.kind === "wait" || pick.kind === "pause" ||
          (pick.kind === "auto" && !pool.selectMembership({ quotaContinuation: true }))) {
        throw codedError("CONFLICT", "Choose an available account to continue.");
      }
      return { ...clearAttempt(payload), status: "running" };
    });
    const running = this.runPasses(specId, workspace, pass, requested)
      .finally(() => this.pending.delete(specId));
    this.pending.set(specId, running);
    return running;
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

  private async runPasses(specId: string, workspace: Workspace, pass: Pass, requested?: SelectionState): Promise<Artifact> {
    let continuationStarted = false;
    const recordStart = () => { continuationStarted = true; };
    let architectBinding: AccountBinding | undefined;
    try {
      if (pass === "architect") {
        const draft = await this.runSelectedPass(specId, workspace, pass,
          [DRAFT_PROMPT, "Request:", this.specPayload(specId).request].join("\n"), SpecDraftSchema, recordStart, requested);
        architectBinding = draft.binding;
        this.save(specId, (payload) => ({
          ...payload, draft: draft.value, error: null,
          ...(payload.pauseId ? { pauseId: crypto.randomUUID(), pausedPass: "skeptic" as const } : {})
        }));
        pass = "skeptic";
        requested = undefined;
      }
      const payload = this.specPayload(specId);
      if (!payload.draft) throw new Error("The draft for this review is unavailable.");
      const { value: review } = await this.runSelectedPass(specId, workspace, pass,
        [REVIEW_PROMPT, "Request:", payload.request, "Draft:", JSON.stringify(payload.draft)].join("\n"),
        SpecReviewSchema, recordStart, requested, architectBinding);
      // One resolution must not unlock two red flags.
      if (new Set(review.assumptions.map((a) => a.id)).size !== review.assumptions.length) {
        throw new Error("Review has duplicate assumption ids");
      }
      const plan = planDag(review.tasks);
      return this.save(specId, (latest) => ({ ...clearPause(latest), status: "awaiting_approval", review, plan, error: null }));
    } catch (err: unknown) {
      const priorAttempt = err instanceof PauseSpec && err.attemptPid ? { attemptPid: err.attemptPid } : {};
      if (requested && !continuationStarted && !this.shutdown.signal.aborted) {
        this.save(specId, (latest) => ({ ...latest, ...priorAttempt, status: "awaiting_model" }));
        throw codedError("CONFLICT", "The chosen account could not start this spec pass.");
      }
      const message = scrub(err instanceof Error ? err.message : String(err)).slice(-2_000);
      if (err instanceof PauseSpec && !this.shutdown.signal.aborted) {
        return this.save(specId, (latest) => ({
          ...latest, ...priorAttempt, status: "awaiting_model", pausedPass: pass, pauseId: crypto.randomUUID(), error: message
        }));
      }
      return this.save(specId, (latest) => this.shutdown.signal.aborted && latest.pauseId && latest.pausedPass
        ? { ...latest, status: "awaiting_model", error: "The spec was interrupted. Choose a model to continue this pass." }
        : { ...clearPause(latest), status: "failed", plan: null, error: message || "Spec run failed" });
    }
  }

  private async runSelectedPass<T>(
    specId: string, workspace: Workspace, pass: Pass, prompt: string, schema: JsonSchemaLike<T>,
    recordStart: () => void, requested?: SelectionState, architectBinding?: AccountBinding
  ): Promise<{ value: T; binding?: AccountBinding }> {
    const pool = this.deps.providerPool;
    const readState = () => this.specPayload(specId).selectionState ?? initialSelectionState();
    let state = requested ?? readState();
    let exhaustedId: string | undefined;
    let limitedModel: string | undefined;
    for (;;) {
      if (this.shutdown.signal.aborted) throw new Error("Spec run stopped.");
      let pick: ReturnType<typeof pickModel>;
      try {
        pick = pickModel(pool, state, "spec", exhaustedId, limitedModel);
      } catch (err: unknown) {
        const choice = state.nextSelection ?? state.selection;
        const slot = state.nextSelection ? "primary" : state.activeSlot ?? "primary";
        const target = choice.mode === "pinned" ? choice[slot] : null;
        if (exhaustedId || (target && pool.checkTarget(target, "spec") === "limited")) throw new PauseSpec(limitMessage);
        throw err;
      }
      if (pick.kind === "pause" || (pick.kind === "wait" && exhaustedId)) throw new PauseSpec(limitMessage);
      if (pick.kind === "wait") throw new Error("The chosen account is busy.");

      const target = pick.kind === "ready" ? pick.target : undefined;
      const switching = Boolean(exhaustedId) || (pick.kind === "ready" && pick.slot === "fallback" &&
        (state.activeSlot !== "fallback" || state.nextSelection !== null));
      const architectId = pass === "skeptic" ? this.specPayload(specId).architectMembershipId : null;
      const exhausted = exhaustedId ? new Set(pool.exhaustedAccounts(exhaustedId)) : undefined;
      const excluded = new Set(exhausted);
      if (architectId) excluded.add(architectId);
      const quotaContinuation = Boolean(exhaustedId || this.specPayload(specId).pauseId);
      const autoMembership = () => pool.selectMembership({ excludeIds: excluded, quotaContinuation }) ??
        (architectId && !exhausted?.has(architectId)
          ? pool.selectMembership({ preferredId: architectId, excludeIds: exhausted, quotaContinuation })
          : null);
      const membership = pick.kind === "ready" ? pick.membership : autoMembership();
      if (!membership) {
        if (switching || quotaContinuation) throw new PauseSpec(limitMessage);
        throw new Error(`No eligible provider membership for the ${pass} pass`);
      }
      const identity = pool.quotaIdentity(membership.id);
      if (!state.nextSelection && architectBinding?.id === membership.id &&
        (architectBinding.adapter !== membership.adapter || architectBinding.identity !== identity)) {
        throw new Error("The chosen account has changed since the architect pass.");
      }

      const next = activated(state, pick);
      let pid: number | undefined;
      let started = false;
      try {
        if (switching && !this.specPayload(specId).pauseId) {
          this.save(specId, (latest) => ({ ...latest, pausedPass: pass, pauseId: crypto.randomUUID() }));
        }
        const value = await this.runPass(membership, workspace, prompt, schema, {
          target, identity,
          handleLimit: () => Boolean(target) || readState().nextSelection?.mode === "pinned",
          onPidAssigned: (childPid) => {
            pid = childPid;
            this.save(specId, (latest) => ({ ...clearAttempt(latest), attemptPid: childPid }));
          },
          onSpawn: (childPid, child) => {
            this.save(specId, (latest) => {
              const latestState = latest.selectionState ?? initialSelectionState();
              const selectionState = next === state ? latestState : {
                ...next, revision: latestState.revision + 1,
                nextSelection: latestState.revision === state.revision ? null : latestState.nextSelection
              };
              return {
                ...latest, selectionState,
                ...(pass === "architect" ? { architectMembershipId: membership.id } : {
                  skepticMembershipId: membership.id, sameMembershipFallback: !target && membership.id === architectId
                })
              };
            });
            started = true;
            recordStart();
            void processStartTime(childPid).then((startedAt) => {
              if (startedAt === null || child.exitCode !== null || child.signalCode !== null || !isProcessAlive(childPid)) return;
              if (this.specPayload(specId).attemptPid === childPid) {
                this.save(specId, (latest) => ({ ...latest, attemptStartedAt: startedAt }));
              }
            }).catch((err: unknown) => console.error("[acp-daemon] could not record spec process identity:", err));
          }
        });
        return { value, binding: target ? { id: membership.id, adapter: membership.adapter, identity } : undefined };
      } catch (err: unknown) {
        if (this.shutdown.signal.aborted) throw new Error("Spec run stopped.");
        if (pid !== undefined && isProcessAlive(pid)) throw new PauseSpec("The previous spec process may still be running.", pid);
        if (switching && (!started || err instanceof AccountLimit)) throw new PauseSpec(limitMessage);
        if (!(err instanceof AccountLimit)) throw err;
        exhaustedId = membership.id;
        limitedModel = err.modelScoped ? target?.model : undefined;
        state = !started && requested ? requested : readState();
      } finally {
        if (pid !== undefined && !isProcessAlive(pid)) this.save(specId, clearAttempt);
      }
    }
  }

  private async runPass<T>(
    membership: ProviderMembershipConfig,
    workspace: Workspace,
    prompt: string,
    schema: JsonSchemaLike<T>,
    options: {
      target?: ModelTarget;
      identity: string | null;
      handleLimit: () => boolean;
      onPidAssigned: (pid: number) => void;
      onSpawn: (pid: number, child: ChildProcess) => void;
    }
  ): Promise<T> {
    const adapter = this.resolveAdapter(membership.adapter);
    const pool = this.deps.providerPool;
    const { target, identity, onPidAssigned, onSpawn, handleLimit } = options;
    const checkTarget = (reservation?: string | null) => {
      if (!target) return;
      const current = pool.getMembership(membership.id);
      if (current?.adapter !== membership.adapter || current.binary !== membership.binary || pool.quotaIdentity(membership.id) !== identity) {
        throw new Error("The chosen account changed before this pass could start.");
      }
      const availability = pool.checkTarget(target, "spec", { reserved: reservation !== undefined, reservedWindowStartedAt: reservation });
      if (availability === "limited") throw new AccountLimit(limitMessage);
      if (availability !== "ready") throw new Error("The chosen account cannot start this pass.");
    };
    checkTarget();
    const reservation = pool.acquireSlot(membership.id);
    let settingsFile: string | undefined;
    try {
      const { rootPath: cwd } = workspace;
      const currentWorkspace = this.deps.repo.getWorkspace(workspace.id) ?? workspace;
      const { active: resolvedActive, warnings } = resolveActiveAttachedFolders(currentWorkspace.attachedFolders, {
        workspaceRoot: cwd, dataDir: this.deps.dataDir, configDir: this.deps.configDir
      });
      if (this.deps.getVaultConfig) {
        const { active: vaultFolders, warnings: vaultWarnings } = resolveReadOnlyVaultFolders(this.deps.getVaultConfig(), currentWorkspace, {
          dataDir: this.deps.dataDir, configDir: this.deps.configDir
        });
        warnings.push(...vaultWarnings);
        const pathKey = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
        const seen = new Set(resolvedActive.map((folder) => pathKey(folder.path)));
        for (const folder of vaultFolders) {
          const key = pathKey(folder.path);
          if (seen.has(key)) continue;
          seen.add(key);
          resolvedActive.push({ ...folder, access: "read-only" });
        }
      }
      const basePromptCost = promptCost(prompt);
      const dirBudget = Math.max(0, Math.min(MAX_ATTACHED_DIR_CHARS, MAX_PROMPT_CHARS - basePromptCost));
      const { fitted: active, skipped, argvCost } = adapter.id === "codex-cli"
        ? { fitted: resolvedActive, skipped: [], argvCost: 0 }
        : fitAttachedFoldersForArgv(resolvedActive, dirBudget);
      for (const { label } of skipped) warnings.push(`Skipped attached folder "${label}": CLI argument budget exceeded.`);
      if (warnings.length > 0) console.warn("[acp-daemon] Spec:", scrub(warnings.join("\n")));
      const promptBudget = Math.max(4_000, MAX_PROMPT_CHARS - argvCost);
      // Cutting it would hide the end of the draft from the reviewer.
      if (clampCliPrompt(prompt, promptBudget) !== prompt) {
        throw new Error("The request and draft are too long to be reviewed completely. Ask for a smaller spec.");
      }
      const attachedPaths = active.map((folder) => folder.path);
      const acpConfig = loadAcpConfig(cwd);
      const denied = [
        ...daemonPrivatePaths(this.deps.dataDir), ...this.bootstrapManager.collectDeniedAbsPaths(cwd, cwd, acpConfig),
        ...collectAttachedDeniedPaths(active, acpConfig)
      ];
      const settings = buildCliSettingsPayload(adapter.id, denied, { readOnly: true }, attachedPaths);
      if (settings) {
        // The suffix lets startup reconciliation remove the file if the daemon crashes.
        settingsFile = path.join(this.deps.dataDir, "runs", `spec-${crypto.randomUUID().slice(0, 8)}-settings.json`);
        writePrivateJson(settingsFile, settings);
      }
      const attachedHint = formatAttachedFoldersPrompt(active, true);
      const withFolders = attachedHint ? `${prompt}\n\n${attachedHint}` : prompt;
      const command = adapter.buildCommand({
        cwd, prompt: clampCliPrompt(withFolders, promptBudget) === withFolders ? withFolders : prompt,
        ...(attachedPaths.length > 0 ? { addDirs: attachedPaths } : {}),
        readOnly: true, settingsFile, model: target?.model, effort: target?.reasoningEffort
      });
      const env = accountEnv(membership);
      const quota = quotaObserver(pool, membership, adapter, identity);
      let threadId: string | null = null;
      checkTarget(reservation);
      const { stdout, stderr } = await runProcess(command.command === adapter.binary ? membership.binary : command.command, command.args, {
        cwd: command.cwd, env, timeoutMs: this.deps.timeoutMs ?? 300_000, signal: this.shutdown.signal, onPidAssigned, onSpawn,
        onLine: adapter.readQuota || membership.adapter === "codex-cli" ? (line, stream) => {
          const parsed = adapter.parseLine(line, stream);
          threadId ??= parsed.externalSessionId ?? null;
          quota.line(parsed.data);
        } : undefined
      }).finally(() => quota.close(threadId)).catch((err: unknown) => {
        if (!(err instanceof ProcessError)) throw err;
        if (!this.shutdown.signal.aborted && /^\d+$/.test(err.reason) && handleLimit() && pool.quotaIdentity(membership.id) === identity) {
          const classified = adapter.classifyError?.(`${err.stdout}\n${err.stderr}`, pool.getErrorRules());
          // A model-scoped limit still stops the pinned model, so its backup takes over; only the cooldown is skipped.
          if (classified?.errorClass === "rate_limit" && (target || !classified.modelScoped)) {
            if (!classified.modelScoped) pool.markCooldown(membership.id, classified.retryAfterSec, scrub(classified.summary));
            throw new AccountLimit(limitMessage, classified.modelScoped);
          }
          if (pool.quotaSignalsFor(membership.id).some((signal) => signal.source === "cli" && signal.status === "exhausted")) {
            throw new AccountLimit(limitMessage);
          }
        }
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
