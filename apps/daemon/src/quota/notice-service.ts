import { randomUUID } from "node:crypto";
import type { QuotaSignal } from "@acp/core";
import type { QuotaNoticeView, WsServerMessage } from "@acp/shared";
import type { StoredNotice } from "../db/model-store.js";
import type { DaemonRepository } from "../db/repository.js";
import type { ProviderPool } from "../orchestrator/provider-pool.js";

const WINDOWS = ["local", "five_hour", "weekly"] as const;

function noticeView({ id, accountId, window, endsAt, status, revision }: StoredNotice): QuotaNoticeView {
  return { id, accountId, window, endsAt, status, revision };
}

export class NoticeService {
  private readonly published = new Map<string, QuotaNoticeView[]>();
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly repo: DaemonRepository,
    private readonly pool: ProviderPool,
    private readonly broadcast: (msg: Extract<WsServerMessage, { kind: "quota.notice.updated" }>) => void
  ) {}

  refresh(accountId: string, now = Date.now()): void {
    if (this.closed) return;
    this.syncAccount(accountId, now);
    for (const alias of this.pool.quotaAliases(accountId)) {
      if (alias !== accountId) this.syncAccount(alias, now);
    }
    this.scheduleExpiry(now);
  }

  refreshAll(now = Date.now()): void {
    if (this.closed) return;
    const accounts = new Set([
      ...this.pool.listStates().map((state) => state.membershipId),
      ...this.repo.models.listNotices().map((notice) => notice.accountId),
      ...this.published.keys()
    ]);
    for (const accountId of accounts) this.syncAccount(accountId, now);
    this.scheduleExpiry(now);
  }

  list(): QuotaNoticeView[] {
    this.refreshAll();
    return [...this.published.values()].flat().sort((a, b) =>
      a.endsAt.localeCompare(b.endsAt) || a.accountId.localeCompare(b.accountId) || a.window.localeCompare(b.window));
  }

  dismiss(id: string): QuotaNoticeView {
    const now = Date.now();
    this.refreshAll(now);
    const view = [...this.published.values()].flat().find((notice) => notice.id === id);
    if (!view || this.closed) {
      throw Object.assign(new Error("Quota notice is no longer active"), { code: "NOT_FOUND" });
    }
    if (view.status === "dismissed") return view;
    const accounts = view.window === "local" ? [view.accountId] : this.pool.quotaAliases(view.accountId);
    const dismissedAt = new Date(now).toISOString();
    let dismissed: QuotaNoticeView = view;
    this.repo.runInTransaction(() => {
      for (const accountId of accounts) {
        const current = this.repo.models.noticeRecords(accountId).find((notice) =>
          notice.window === view.window && notice.endsAt === view.endsAt);
        if (!current || current.dismissedAt) continue;
        const next: StoredNotice = {
          ...current, dismissedAt, status: current.status === "warning" ? "dismissed" : current.status,
          revision: current.revision + 1
        };
        this.repo.models.saveNoticeRecord(next);
        if (next.id === id) dismissed = noticeView(next);
      }
    });
    for (const accountId of accounts) this.syncAccount(accountId, now);
    return dismissed;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  private syncAccount(accountId: string, now: number): void {
    const active = this.repo.runInTransaction(() => {
      const membership = this.pool.getMembership(accountId);
      // Getting the quota signals refreshes the account binding and drops data belonging to a previously configured account.
      const signals = this.pool.quotaSignalsFor(accountId, now);
      const state = membership && this.pool.getState(accountId);
      const records = this.repo.models.noticeRecords(accountId);
      if (!membership || !state) {
        for (const record of records) this.repo.models.deleteNotice(record.id);
        return [];
      }
      // Resolved Codex aliases share CLI windows. Each alias has its own local counter.
      const aliasNotices = membership.adapter === "codex-cli" && state.quota.length
        ? this.pool.quotaAliases(accountId).filter((id) => id !== accountId)
          .flatMap((id) => {
            this.pool.quotaIdentity(id);
            return this.repo.models.noticeRecords(id);
          })
        : [];
      const notices: QuotaNoticeView[] = [];
      for (const window of WINDOWS) {
        const sample = state.quota.find((quota) => quota.window === window);
        const observedAt = window === "local" ? state.windowStartedAt : sample?.observedAt;
        const reset = window === "local" && state.windowStartedAt
          ? new Date(Date.parse(state.windowStartedAt) + membership.windowDurationSec * 1000).toISOString()
          : sample?.resetsAt && new Date(sample.resetsAt).toISOString();
        const matching = records.filter((record) => record.window === window);
        const prior = matching.find((record) => observedAt && (window === "local"
          ? record.firstObservedAt === observedAt
          : record.endsAt === reset || ((!reset || !record.resetReported) && Date.parse(observedAt) < Date.parse(record.endsAt))));
        const signal = signals.find((signal) => signal.window === window);
        const ownEnd = signal?.endsAt ?? reset ?? prior?.endsAt;
        const resetReported = Boolean(reset || prior?.resetReported);
        // A report inside a shared estimated window can refine its end for both aliases.
        const aliases = window !== "local" && observedAt && ownEnd ? aliasNotices.filter((notice) =>
          notice.window === window && (notice.endsAt === ownEnd ||
            ((!resetReported || !notice.resetReported) && Date.parse(notice.firstObservedAt) <= Date.parse(observedAt) &&
              Date.parse(observedAt) < Date.parse(notice.endsAt) && Date.parse(notice.firstObservedAt) < Date.parse(ownEnd)))) : [];
        const aliasAnchor = aliases.find((notice) => notice.resetReported) ?? (!prior ? aliases[0] : undefined);
        const inherited = resetReported ? undefined : aliasAnchor;
        const endsAt = inherited?.endsAt ?? ownEnd;
        const activeWindow = endsAt && Date.parse(endsAt) > now;
        // A delayed report without a reset can still belong to the last expired CLI window.
        const keepAnchor = activeWindow || sample !== undefined;
        for (const record of matching) {
          if (record !== prior || !keepAnchor) this.repo.models.deleteNotice(record.id);
        }
        if (!observedAt || !endsAt || !keepAnchor || (!signal && !prior)) continue;

        const sharedDismissal = aliases.find((notice) => notice.dismissedAt &&
          (notice.endsAt === endsAt || !notice.resetReported))?.dismissedAt;
        const record = this.updateNotice({ accountId, window, endsAt, observedAt: inherited?.firstObservedAt ?? observedAt,
          signal: activeWindow ? signal : undefined, prior, sharedDismissal, enabled: membership.enabled,
          resetReported: resetReported || Boolean(inherited?.resetReported) });
        if (record.status !== "cleared") notices.push(noticeView(record));
      }
      return notices;
    });
    this.publish(accountId, active);
  }

  private updateNotice(options: {
    accountId: string;
    window: QuotaNoticeView["window"];
    endsAt: string;
    observedAt: string;
    signal?: QuotaSignal;
    prior?: StoredNotice;
    sharedDismissal?: string | null;
    enabled: boolean;
    resetReported: boolean;
  }): StoredNotice {
    const { accountId, window, endsAt, observedAt, signal, prior, enabled, resetReported } = options;
    const dismissedAt = prior?.dismissedAt ?? options.sharedDismissal ?? null;
    const status = enabled && signal?.status === "warning" ? (dismissedAt ? "dismissed" : "warning") : "cleared";
    if (prior && prior.status === status && prior.endsAt === endsAt &&
      prior.resetReported === resetReported && prior.dismissedAt === dismissedAt) return prior;
    const record: StoredNotice = {
      id: prior?.id ?? `qn_${randomUUID()}`, accountId, window, endsAt, resetReported, dismissedAt, status,
      firstObservedAt: prior?.firstObservedAt ?? observedAt, revision: prior ? prior.revision + 1 : 0
    };
    this.repo.models.saveNoticeRecord(record);
    return record;
  }

  private publish(accountId: string, active: QuotaNoticeView[]): void {
    const previous = this.published.get(accountId) ?? [];
    if (active.length) this.published.set(accountId, active);
    else this.published.delete(accountId);
    for (const notice of previous) {
      if (!active.some((current) => current.id === notice.id)) {
        this.broadcast({ kind: "quota.notice.updated", ...notice, status: "cleared", revision: notice.revision + 1 });
      }
    }
    for (const notice of active) {
      if (!previous.some((old) => old.id === notice.id && old.revision === notice.revision)) {
        this.broadcast({ kind: "quota.notice.updated", ...notice });
      }
    }
  }

  private scheduleExpiry(now: number): void {
    clearTimeout(this.timer);
    const next = this.repo.models.listNotices().find((notice) => Date.parse(notice.endsAt) > now);
    if (!next) return;
    const delay = Math.min(Date.parse(next.endsAt) - now, 2 ** 31 - 1);
    this.timer = setTimeout(() => this.refreshAll(), delay);
    this.timer.unref();
  }
}
