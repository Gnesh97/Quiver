import type { AdapterContract } from "@acp/shared";
import { AntigravityCliAdapter } from "./antigravity-cli.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { CodexCliAdapter } from "./codex-cli.js";

export * from "./antigravity-cli.js";
export * from "./codex-cli.js";
export * from "./codex-rollout.js";
export * from "./claude-code.js";
export * from "./deny-settings.js";
export * from "./effort-clamp.js";
export * from "./error-classifier.js";

const adapters = new Map<string, AdapterContract>([
  ["codex-cli", new CodexCliAdapter()],
  ["claude-code", new ClaudeCodeAdapter()],
  ["antigravity-cli", new AntigravityCliAdapter()]
]);

export function getAdapter(id: string): AdapterContract {
  const adapter = adapters.get(id);
  if (!adapter) {
    throw new Error(`Unknown adapter: ${id}`);
  }
  return adapter;
}
