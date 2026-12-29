import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  selectionSchema, type ErrorRules, type ModelCatalog, type ModelEfforts, type ModelSelection, type ModelTarget,
  type ProviderMembershipConfig, type ProviderState, type QuotaWindow
} from "@acp/shared";
import { getAdapter } from "@acp/adapters";
import {
  buildModelCatalog, childEnv, exhaustedAccounts, orderByQuota, quotaSignals, usedRatio,
  type Availability, type ProvidersConfigLoader, type QuotaSignal
} from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";

const CLAUDE_PROFILE_DROP_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_FOUNDRY_RESOURCE"
];
const CODEX_PROFILE_DROP_ENV = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN"
];

/** No shell reads providers.yaml, so a leading ~ is expanded here. */
function resolveHome(dir: string): string {
  return path.resolve(dir.replace(/^~(?=$|[\\/])/, () => os.homedir()));
}

/** Resolve the account profile before the CLI changes working directory. */
export function profileHomeOf(
  m: Pick<ProviderMembershipConfig, "adapter" | "codexHome" | "claudeConfigDir">,
  home = os.homedir(),
  env = process.env
): string | null {
  if (m.adapter === "codex-cli") return resolveHome(m.codexHome ?? env.CODEX_HOME ?? path.join(home, ".codex"));
  if (m.adapter === "claude-code") return resolveHome(m.claudeConfigDir ?? env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude"));
  return null;
}

function hasInheritedEnv(keys: string[], env: NodeJS.ProcessEnv = process.env): boolean {
  const targets = new Set(keys.map((key) => key.toUpperCase()));
  return Object.entries(env).some(([key, value]) => value !== undefined && targets.has(key.toUpperCase()));
}

export function accountEnv(m: ProviderMembershipConfig | null, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const drop = ["CLAUDECODE"];
  const profileVars: Record<string, string> = {};
  if (m?.adapter === "codex-cli") {
    if (m.codexHome !== undefined) drop.push(...CODEX_PROFILE_DROP_ENV);
    if (m.codexHome !== undefined || process.env.CODEX_HOME !== undefined) profileVars.CODEX_HOME = profileHomeOf(m)!;
  } else if (m?.adapter === "claude-code") {
    if (m.claudeConfigDir !== undefined) drop.push(...CLAUDE_PROFILE_DROP_ENV);
    if (m.claudeConfigDir !== undefined || process.env.CLAUDE_CONFIG_DIR !== undefined) profileVars.CLAUDE_CONFIG_DIR = profileHomeOf(m)!;
  }
  const overridden = new Set(Object.keys(profileVars).map((key) => key.toUpperCase()));
  const filteredExtra = extra
    ? Object.fromEntries(Object.entries(extra).filter(([key]) => !overridden.has(key.toUpperCase())))
    : undefined;
  return childEnv({ ...filteredExtra, ...profileVars }, drop);
}

function normalizeHome(home: string): string {
  return process.platform === "win32" ? home.toLowerCase() : home;
}

function inheritedCredentialSuffix(m: Pick<ProviderMembershipConfig, "adapter" | "codexHome" | "claudeConfigDir">): string {
  if (m.adapter === "claude-code" && m.claudeConfigDir === undefined && hasInheritedEnv(CLAUDE_PROFILE_DROP_ENV)) {
    return "::inherited-env";
  }
  if (m.adapter === "codex-cli" && m.codexHome === undefined && hasInheritedEnv(CODEX_PROFILE_DROP_ENV)) {
    return "::inherited-env";
  }
  return "";
}

function resolvedProfileHome(m: Pick<ProviderMembershipConfig, "adapter" | "codexHome" | "claudeConfigDir">): string | undefined {
  if (m.adapter === "antigravity-cli") return "shared";
  const dir = profileHomeOf(m);
  if (!dir) return undefined;
  try {
    const home = fs.realpathSync.native(dir);
    return fs.statSync(home).isDirectory() ? normalizeHome(home) + inheritedCredentialSuffix(m) : undefined;
  } catch {
    return undefined;
  }
}

function quotaHomeOf(m: Pick<ProviderMembershipConfig, "adapter" | "codexHome" | "claudeConfigDir">): string | null {
  if (m.adapter === "antigravity-cli") return "shared";
  const dir = profileHomeOf(m);
  if (!dir) return null;
  return resolvedProfileHome(m) ?? (normalizeHome(dir) + inheritedCredentialSuffix(m));
}

export interface SelectOptions {
  /** An explicit resume must not consume the pending request on an exhausted account. */
  quotaContinuation?: boolean;
  preferredId?: string;
  adapterFilter?: string;
  excludeIds?: Set<string>;
  /** Lead Chat turns are not slot-bound, so a busy membership stays eligible. */
  ignoreConcurrency?: boolean;
  /** Heavy work stays on an account with a top model while there is room. */
  weight?: "routine" | "heavy";
  hasTopModel?: (adapterId: string) => boolean;
}

export class ProviderPool {
  /** What each binary last reported; some models need a newer CLI. */
  private readonly cliVersions = new Map<string, string>();
  private onCatalogChanged?: () => void;
  private readonly activeCounts = new Map<string, number>();
  private modelEfforts: ModelEfforts = {};

  constructor(
    private readonly repo: DaemonRepository,
    private readonly configLoader: ProvidersConfigLoader,
    private onUpdated?: (state: ProviderState) => void
  ) {
    this.syncConfig();
  }

  setOnUpdated(fn: (state: ProviderState) => void): void {
    this.onUpdated = fn;
  }

  /** A probed CLI version can add or remove models, which clients must read again. */
  setOnCatalogChanged(fn: () => void): void {
    this.onCatalogChanged = fn;
  }

  getErrorRules(): ErrorRules {
    return this.configLoader.getConfig().errorRules;
  }

  getMaxHandoffs(): number {
    return this.configLoader.getConfig().maxHandoffs;
  }

  syncConfig(): void {
    this.repo.runInTransaction(() => {
      for (const m of this.configLoader.getConfig().memberships) {
        this.repo.upsertProviderState(m);
        this.quotaIdentity(m.id);
      }
    });
  }

  setModelEfforts(efforts: ModelEfforts): void {
    this.modelEfforts = efforts;
  }

  private quotaAccounts() {
    return this.configLoader.getConfig().memberships.map((m) =>
      ({ ...m, quotaKey: resolvedProfileHome(m), cliVersion: this.cliVersions.get(m.binary) }));
  }

  modelCatalog(): ModelCatalog {
    return buildModelCatalog(this.quotaAccounts(), this.modelEfforts);
  }

  exhaustedAccounts(membershipId: string): ReadonlySet<string> {
    return exhaustedAccounts(this.quotaAccounts(), membershipId);
  }

  quotaAliases(membershipId: string): string[] {
    const membership = this.getMembership(membershipId);
    if (!membership) return [membershipId];
    const home = resolvedProfileHome(membership);
    if (!home) return [membershipId];
    return this.configLoader.getConfig().memberships
      .filter((candidate) => candidate.id === membershipId ||
        (candidate.adapter === membership.adapter && resolvedProfileHome(candidate) === home))
      .map((candidate) => candidate.id);
  }

  validateSelection(selection: ModelSelection): void {
    const catalog = selection.mode === "auto" ? [] : this.modelCatalog();
    const result = selectionSchema(catalog).safeParse(selection);
    if (!result.success) {
      throw Object.assign(new Error(result.error.issues[0]?.message ?? "Choose an available account, model and effort."), {
        status: 409, code: "CONFLICT"
      });
    }
  }

  quotaSignalsFor(membershipId: string, now = Date.now()): QuotaSignal[] {
    const membership = this.getMembership(membershipId);
    if (!membership) return [];
    this.quotaIdentity(membershipId);
    const state = this.getState(membershipId);
    if (!state) return [];
    return quotaSignals(state, state.quota, {
      criticalRatio: this.configLoader.getConfig().quota.criticalRatio,
      windowDurationSec: membership.windowDurationSec
    }, now, this.repo.models.listNotices());
  }

  checkTarget(
    target: ModelTarget,
    role: "lead" | "worker" | "spec",
    { reserved, reservedWindowStartedAt }: { reserved?: boolean; reservedWindowStartedAt?: string | null } = {}
  ): Availability {
    const membership = this.getMembership(target.accountId);
    if (!membership || !selectionSchema(buildModelCatalog([{ ...membership, cliVersion: this.cliVersions.get(membership.binary) }], this.modelEfforts))
      .safeParse({ mode: "pinned", primary: target, fallback: null }).success) return "invalid";

    return this.availability(membership, role, reserved, reservedWindowStartedAt);
  }

  /** The strict check of an explicit continuation, for an account that Auto already chose. */
  checkAccount(
    membershipId: string, role: "lead" | "worker" | "spec",
    { reserved, reservedWindowStartedAt }: { reserved?: boolean; reservedWindowStartedAt?: string | null } = {}
  ): Availability {
    const membership = this.getMembership(membershipId);
    return membership ? this.availability(membership, role, reserved, reservedWindowStartedAt) : "invalid";
  }

  private availability(
    membership: ProviderMembershipConfig, role: "lead" | "worker" | "spec",
    reserved?: boolean, reservedWindowStartedAt?: string | null
  ): Availability {
    const identity = this.quotaIdentity(membership.id);
    const state = this.getState(membership.id);
    if (!state || state.healthStatus === "unavailable") return "unavailable";
    const heldSlot = reserved && role !== "lead" && state.activeRuns > 0 ? 1 : 0;
    const heldTurn = reservedWindowStartedAt === undefined || reservedWindowStartedAt === state.windowStartedAt ? heldSlot : 0;

    const now = Date.now();
    const { memberships, quota } = this.configLoader.getConfig();
    const aliases = memberships.filter((m) => m.id === membership.id ||
      (m.adapter === membership.adapter && this.quotaIdentity(m.id) === identity));
    const notices = this.repo.models.listNotices();
    let counted = 0;
    let windowLimit = membership.windowLimit;
    for (const alias of aliases) {
      const current = alias.id === membership.id ? state : this.getState(alias.id);
      if (!current) continue;
      if (alias.enabled) windowLimit = Math.min(windowLimit, alias.windowLimit);
      if (current.cooldownUntil && Date.parse(current.cooldownUntil) > now) return "limited";
      if (quotaSignals(current, current.quota, {
        criticalRatio: quota.criticalRatio, windowDurationSec: alias.windowDurationSec
      }, now, notices).some((signal) => signal.source === "cli" && signal.status === "exhausted")) return "limited";
      if (current.windowStartedAt && Date.parse(current.windowStartedAt) + alias.windowDurationSec * 1000 > now) {
        counted += Math.max(0, current.windowCount - (alias.id === membership.id ? heldTurn : 0));
      }
    }
    if (counted >= windowLimit) return "limited";
    return role !== "lead" && state.activeRuns - heldSlot >= membership.concurrencyLimit ? "busy" : "ready";
  }

  private overlayActive(state: ProviderState): ProviderState {
    const activeRuns = this.activeCounts.get(state.membershipId) ?? 0;
    const windowDurationSec = this.configLoader.getConfig().memberships.find((m) => m.id === state.membershipId)?.windowDurationSec;
    const withWindow = windowDurationSec !== undefined ? { windowDurationSec } : {};
    const expired = state.cooldownUntil && Date.parse(state.cooldownUntil) <= Date.now();
    if (expired) {
      this.repo.resetProviderCooldown(state.membershipId);
      const refreshed = this.repo.getProviderState(state.membershipId);
      if (refreshed) return { ...refreshed, ...withWindow, activeRuns };
    }
    return { ...state, ...withWindow, activeRuns };
  }

  listStates(): ProviderState[] {
    const cfgIds = new Set(this.configLoader.getConfig().memberships.map((m) => m.id));
    return this.repo
      .listProviderStates()
      .filter((s) => cfgIds.has(s.membershipId))
      .sort((a, b) => a.priority - b.priority)
      .map((s) => this.overlayActive(s));
  }

  getState(membershipId: string): ProviderState | null {
    const row = this.repo.getProviderState(membershipId);
    return row ? this.overlayActive(row) : null;
  }

  selectMembership(opts?: SelectOptions): ProviderMembershipConfig | null {
    return this.select(opts).membership;
  }

  /** selectMembership, plus why the account that comes first by priority was passed over. */
  select(opts?: SelectOptions): { membership: ProviderMembershipConfig | null; reason?: string } {
    const excludeIds = opts?.excludeIds ?? new Set<string>();
    const { memberships, quota } = this.configLoader.getConfig();
    const now = Date.now();
    const used = new Map<string, number>();

    const isAvailable = (m: ProviderMembershipConfig) => {
      if (opts?.quotaContinuation && this.availability(m, opts.ignoreConcurrency ? "lead" : "worker") !== "ready") return false;
      const aliases = this.quotaAliases(m.id);
      let counted = 0;
      let windowLimit = m.windowLimit;
      for (const aliasId of aliases) {
        const alias = this.getMembership(aliasId);
        if (alias?.enabled) windowLimit = Math.min(windowLimit, alias.windowLimit);
        const aliasState = this.getState(aliasId);
        if (!aliasState) continue;
        if (aliasState.cooldownUntil && Date.parse(aliasState.cooldownUntil) > now) return false;
        if (alias && aliasState.windowStartedAt !== null &&
            Date.parse(aliasState.windowStartedAt) + alias.windowDurationSec * 1000 > now) {
          counted += aliasState.windowCount;
        }
      }
      if (counted >= windowLimit) return false;
      const state = this.getState(m.id);
      if (!state) return true;
      if (state.healthStatus === "unavailable") return false;
      used.set(m.id, usedRatio(state, state.quota, m.windowDurationSec, now, quota.criticalRatio));
      return opts?.ignoreConcurrency === true || state.activeRuns < m.concurrencyLimit;
    };

    const available = memberships
      .filter((m) => m.enabled && !excludeIds.has(m.id) && (!opts?.adapterFilter || m.adapter === opts.adapterFilter))
      .sort((a, b) => a.priority - b.priority)
      .filter(isAvailable);
    const preferred = available.find((m) => m.id === opts?.preferredId);
    if (preferred) return { membership: preferred };

    const usedOf = (id: string) => used.get(id) ?? 0;
    const [chosen] = orderByQuota(available, usedOf, {
      ...quota,
      weight: opts?.weight ?? "routine",
      hasTopModel: (id) => opts?.hasTopModel?.(available.find((m) => m.id === id)!.adapter) ?? true
    });
    const first = available[0];
    if (!chosen || !first || chosen === first) return { membership: chosen ?? null };
    const reason = usedOf(first.id) >= quota.criticalRatio
      ? `${first.label} is near its limit, so ${chosen.label} takes this task.`
      : usedOf(first.id) > usedOf(chosen.id)
        ? `${first.label} has less room left, so ${chosen.label} takes this task.`
        : `${chosen.label} has a top model, so it takes this heavy task.`;
    return { membership: chosen, reason };
  }

  /** Refresh the private account binding before using its quota or resuming its CLI session. */
  quotaIdentity(membershipId: string): string | null {
    const membership = this.getMembership(membershipId);
    if (!membership) return null;
    const home = quotaHomeOf(membership);
    if (home === null) return `${membership.adapter}:${membership.id}`;
    const configured = membership.adapter === "antigravity-cli" ? "shared" : normalizeHome(profileHomeOf(membership)!);
    let legacyDefaultHome: string | undefined;
    if (membership.adapter === "antigravity-cli") legacyDefaultHome = "shared";
    else if (membership.adapter === "claude-code") {
      legacyDefaultHome = quotaHomeOf({ adapter: "claude-code" }) ?? undefined;
    }
    this.repo.setProviderHome(membership.id, home, configured, legacyDefaultHome);
    return `${membership.adapter}:${home}`;
  }

  /** Keeps what a CLI reported about its account limits. */
  observeQuota(membershipId: string, windows: QuotaWindow[], expectedIdentity?: string | null): void {
    if (windows.length === 0 || expectedIdentity === null) return;
    const identity = this.quotaIdentity(membershipId);
    if (!identity || (expectedIdentity !== undefined && expectedIdentity !== identity)) return;
    this.repo.runInTransaction(() => {
      for (const window of windows) this.repo.insights.saveQuota(membershipId, window);
    });
    this.emit(membershipId);
  }

  getMembership(membershipId: string): ProviderMembershipConfig | null {
    return this.configLoader.getMembership(membershipId) ?? null;
  }

  hasMembership(membershipId: string): boolean {
    return Boolean(this.configLoader.getMembership(membershipId));
  }

  /** Counts a turn against the rate window without occupying a worker slot. */
  recordWindowUsage(membershipId: string): void {
    const cfg = this.configLoader.getMembership(membershipId);
    if (cfg) this.repo.incrementProviderWindow(membershipId, cfg.windowDurationSec);
    this.emit(membershipId);
  }

  getFallbackOrder(selectedId: string | null): string[] {
    const excluded = selectedId ? this.exhaustedAccounts(selectedId) : new Set<string>();
    return this.configLoader
      .getConfig()
      .memberships.filter((m) => m.enabled && !excluded.has(m.id))
      .sort((a, b) => a.priority - b.priority)
      .map((m) => m.id);
  }

  /** Returns the window containing this slot's usage for a recheck before launch. */
  acquireSlot(membershipId: string): string | null {
    const cfg = this.configLoader.getMembership(membershipId);
    const before = this.activeCounts.get(membershipId) ?? 0;
    this.activeCounts.set(membershipId, before + 1);
    try {
      if (cfg) this.repo.incrementProviderWindow(membershipId, cfg.windowDurationSec);
      return this.emit(membershipId)?.windowStartedAt ?? null;
    } catch (err: unknown) {
      // The caller does not own the slot, so nobody would release it.
      this.activeCounts.set(membershipId, before);
      throw err;
    }
  }

  releaseSlot(membershipId: string): void {
    this.activeCounts.set(membershipId, Math.max(0, (this.activeCounts.get(membershipId) ?? 1) - 1));
    this.emit(membershipId);
  }

  /** Returns the run of a slot whose CLI never started. The caller still releases the slot. */
  refundRun(membershipId: string, reservation: { accountIdentity: string | null; windowStartedAt: string | null }): void {
    if (reservation.windowStartedAt && this.quotaIdentity(membershipId) === reservation.accountIdentity) {
      this.repo.refundProviderWindow(membershipId, reservation.windowStartedAt);
    }
  }

  markCooldown(membershipId: string, retryAfterSec: number | null, lastError: string): void {
    const fallbackSec = this.configLoader.getConfig().defaultCooldownSec;
    const sec = retryAfterSec && retryAfterSec > 0 ? retryAfterSec : fallbackSec;
    const until = new Date(Date.now() + sec * 1000).toISOString();
    this.repo.markProviderCooldown(membershipId, until, lastError.slice(0, 300));
    this.emit(membershipId);
  }

  markUnavailable(membershipId: string, lastError: string): void {
    this.repo.markProviderUnavailable(membershipId, lastError.slice(0, 300));
    this.emit(membershipId);
  }

  resetCooldown(membershipId: string): ProviderState | null {
    this.repo.resetProviderCooldown(membershipId);
    // A manual reset also distrusts what the CLI said; an expired cooldown does not come through here.
    this.repo.insights.clearQuota(membershipId);
    const state = this.getState(membershipId);
    if (state) this.onUpdated?.(state);
    return state;
  }

  async runHealthChecks(): Promise<ProviderState[]> {
    const results: ProviderState[] = [];
    const offered = JSON.stringify(this.modelCatalog());
    for (const m of this.configLoader.getConfig().memberships) {
      const health = await getAdapter(m.adapter).healthCheck(m.binary, accountEnv(m));
      if (health.version) this.cliVersions.set(m.binary, health.version);
      const existing = this.getState(m.id);
      const inCooldown = existing?.cooldownUntil && Date.parse(existing.cooldownUntil) > Date.now();
      const status = !health.ok ? "unavailable" : inCooldown ? "cooldown" : "healthy";
      // A slow probe says nothing about the CLI, so the previous status stays.
      if (!health.timedOut) this.repo.updateProviderHealth(m.id, status, health.error);
      const updated = this.getState(m.id);
      if (updated) {
        this.onUpdated?.(updated);
        results.push(updated);
      }
    }
    if (JSON.stringify(this.modelCatalog()) !== offered) this.onCatalogChanged?.();
    return results;
  }

  private emit(membershipId: string): ProviderState | null {
    const state = this.getState(membershipId);
    if (state) this.onUpdated?.(state);
    return state;
  }
}
