import os from "node:os";
import path from "node:path";
import type { ErrorRules, ProviderMembershipConfig, ProviderState, QuotaWindow } from "@acp/shared";
import { getAdapter } from "@acp/adapters";
import { orderByQuota, usedRatio, type ProvidersConfigLoader } from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";

/** A codex home as an absolute path. No shell reads providers.yaml, so a leading ~ is expanded here. */
function resolveHome(dir: string): string {
  return path.resolve(dir.replace(/^~(?=$|[\\/])/, () => os.homedir()));
}

/** Added to the environment of every codex process of an account that has its own CODEX_HOME. */
export function codexEnv(m: ProviderMembershipConfig | null): Record<string, string> {
  return m?.adapter === "codex-cli" && m.codexHome ? { CODEX_HOME: resolveHome(m.codexHome) } : {};
}

/** The folder a codex account writes its sessions to. */
export function codexHomeOf(m: ProviderMembershipConfig): string {
  return resolveHome(m.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"));
}

export interface SelectOptions {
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
  private readonly activeCounts = new Map<string, number>();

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

  getErrorRules(): ErrorRules {
    return this.configLoader.getConfig().errorRules;
  }

  getMaxHandoffs(): number {
    return this.configLoader.getConfig().maxHandoffs;
  }

  syncConfig(): void {
    for (const m of this.configLoader.getConfig().memberships) {
      this.repo.upsertProviderState(m);
      this.repo.setProviderCodexHome(m.id, m.adapter === "codex-cli" ? codexHomeOf(m) : "");
    }
  }

  private overlayActive(state: ProviderState): ProviderState {
    const activeRuns = this.activeCounts.get(state.membershipId) ?? 0;
    const expired = state.cooldownUntil && Date.parse(state.cooldownUntil) <= Date.now();
    if (expired) {
      this.repo.resetProviderCooldown(state.membershipId);
      const refreshed = this.repo.getProviderState(state.membershipId);
      if (refreshed) return { ...refreshed, activeRuns };
    }
    return { ...state, activeRuns };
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
      const state = this.getState(m.id);
      if (!state) return true;
      if (state.cooldownUntil && Date.parse(state.cooldownUntil) > now) return false;
      if (state.healthStatus === "unavailable") return false;
      const windowActive =
        state.windowStartedAt !== null && now - Date.parse(state.windowStartedAt) < m.windowDurationSec * 1000;
      if (windowActive && state.windowCount >= m.windowLimit) return false;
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

  /** Keeps what a CLI reported about its account limits. */
  observeQuota(membershipId: string, windows: QuotaWindow[]): void {
    if (windows.length === 0) return;
    for (const window of windows) this.repo.insights.saveQuota(membershipId, window);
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
    return this.configLoader
      .getConfig()
      .memberships.filter((m) => m.enabled && m.id !== selectedId)
      .sort((a, b) => a.priority - b.priority)
      .map((m) => m.id);
  }

  acquireSlot(membershipId: string): void {
    const cfg = this.configLoader.getMembership(membershipId);
    const before = this.activeCounts.get(membershipId) ?? 0;
    this.activeCounts.set(membershipId, before + 1);
    try {
      if (cfg) this.repo.incrementProviderWindow(membershipId, cfg.windowDurationSec);
      this.emit(membershipId);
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
    for (const m of this.configLoader.getConfig().memberships) {
      const health = await getAdapter(m.adapter).healthCheck(m.binary);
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
    return results;
  }

  private emit(membershipId: string): void {
    const state = this.getState(membershipId);
    if (state) this.onUpdated?.(state);
  }
}
