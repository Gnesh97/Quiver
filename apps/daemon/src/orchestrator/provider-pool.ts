import type { ErrorRules, ProviderMembershipConfig, ProviderState } from "@acp/shared";
import { getAdapter } from "@acp/adapters";
import type { ProvidersConfigLoader } from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";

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

  selectMembership(opts?: {
    preferredId?: string;
    adapterFilter?: string;
    excludeIds?: Set<string>;
    /** Lead Chat turns are not slot-bound, so a busy membership stays eligible. */
    ignoreConcurrency?: boolean;
  }): ProviderMembershipConfig | null {
    const excludeIds = opts?.excludeIds ?? new Set<string>();
    const candidates = this.configLoader
      .getConfig()
      .memberships.filter(
        (m) => m.enabled && !excludeIds.has(m.id) && (!opts?.adapterFilter || m.adapter === opts.adapterFilter)
      )
      .sort((a, b) => a.priority - b.priority);

    const isAvailable = (m: ProviderMembershipConfig) => {
      const state = this.getState(m.id);
      if (!state) return true;
      if (state.cooldownUntil && Date.parse(state.cooldownUntil) > Date.now()) return false;
      if (state.healthStatus === "unavailable") return false;
      const windowActive =
        state.windowStartedAt !== null && Date.now() - Date.parse(state.windowStartedAt) < m.windowDurationSec * 1000;
      if (windowActive && state.windowCount >= m.windowLimit) return false;
      return opts?.ignoreConcurrency === true || state.activeRuns < m.concurrencyLimit;
    };

    if (opts?.preferredId) {
      const preferred = candidates.find((m) => m.id === opts.preferredId);
      if (preferred && isAvailable(preferred)) return preferred;
    }
    return candidates.find(isAvailable) ?? null;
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
