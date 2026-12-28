import { readCodexRollout } from "@acp/adapters";
import type { AdapterContract, ProviderMembershipConfig } from "@acp/shared";
import { profileHomeOf, type ProviderPool } from "../orchestrator/provider-pool.js";

/** Capture the launch account before output arrives. Config can change while the CLI or a rollout read is in progress. */
export function quotaObserver(
  pool: ProviderPool,
  membership: ProviderMembershipConfig,
  adapter: AdapterContract,
  identity: string | null
) {
  const codexHome = membership.adapter === "codex-cli" ? profileHomeOf(membership) : null;
  return {
    line(data: Record<string, unknown>): void {
      if (!adapter.readQuota) return;
      try {
        pool.observeQuota(membership.id, adapter.readQuota(data, new Date()), identity);
      } catch {
        console.error("[acp-daemon] could not record CLI quota.");
      }
    },
    async close(threadId: string | null): Promise<void> {
      if (!codexHome || !threadId || !identity) return;
      try {
        if (pool.quotaIdentity(membership.id) !== identity) return;
        pool.observeQuota(membership.id, await readCodexRollout(threadId, codexHome), identity);
      } catch {
        console.error("[acp-daemon] could not record rollout quota.");
      }
    }
  };
}
