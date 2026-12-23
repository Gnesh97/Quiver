import type { AdapterContract } from "@acp/shared";
import { CodexCliAdapter } from "./codex-cli.js";

export * from "./codex-cli.js";

const adapters = new Map<string, AdapterContract>([["codex-cli", new CodexCliAdapter()]]);

export function getAdapter(id: string): AdapterContract {
  const adapter = adapters.get(id);
  if (!adapter) {
    throw new Error(`Unknown adapter: ${id}`);
  }
  return adapter;
}
