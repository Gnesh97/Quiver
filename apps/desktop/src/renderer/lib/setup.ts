import type { DryRunPreview, ProviderState, Workspace } from "@acp/shared";

export interface SetupState {
  step: "detect" | "workspace" | "task" | "done";
  blocker: string | null;
}

/** By adapter id. Links are shown as text: the app opens no external windows. */
export const CLI_HELP: Record<string, { install: string; login: string }> = {
  "codex-cli": { install: "npm install -g @openai/codex", login: "codex login" },
  "claude-code": { install: "npm install -g @anthropic-ai/claude-code", login: "claude auth login" },
  "antigravity-cli": { install: "https://antigravity.google", login: "agy" }
};

/** A cooling-down CLI is installed, only rate limited. */
export function isCliFound(provider: ProviderState): boolean {
  return provider.healthStatus === "healthy" || provider.healthStatus === "cooldown";
}

export function setupState(input: {
  providers: ProviderState[];
  workspaces: Workspace[];
  preview: DryRunPreview | null;
  /** The first task has been created. */
  started?: boolean;
}): SetupState {
  const { providers, workspaces, preview, started } = input;
  if (started) return { step: "done", blocker: null };
  const enabled = providers.filter((provider) => provider.enabled);
  if (!enabled.some(isCliFound)) {
    return {
      step: "detect",
      blocker: enabled.some((provider) => provider.healthStatus === "unknown")
        ? "Still checking your AI accounts..."
        : "No AI account was found. Install one of the tools below, then check again."
    };
  }
  if (workspaces.length === 0) return { step: "workspace", blocker: null };
  // createWorktree rejects dirty repositories.
  if (preview?.dirtyRepo) return { step: "task", blocker: "The repository has uncommitted changes: commit or stash first." };
  if (preview && !preview.selectedMembershipId) {
    return { step: "task", blocker: "No AI account is free to run the task right now." };
  }
  return { step: "task", blocker: null };
}
