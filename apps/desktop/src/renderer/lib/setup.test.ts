import { describe, expect, it } from "vitest";
import type { DryRunPreview, ProviderState, Workspace } from "@acp/shared";
import { setupState } from "./setup.js";

const provider = (healthStatus: ProviderState["healthStatus"], enabled = true) =>
  ({ membershipId: "m", adapter: "codex-cli", enabled, healthStatus }) as ProviderState;
const workspaces = [{ id: "w" } as Workspace];
const preview = (patch: Partial<DryRunPreview>) =>
  ({ dirtyRepo: false, selectedMembershipId: "m", ...patch }) as DryRunPreview;

describe("setupState", () => {
  it("stays on detect until an enabled CLI is found", () => {
    for (const providers of [[], [provider("unavailable")], [provider("healthy", false)]]) {
      const state = setupState({ providers, workspaces, preview: null });
      expect(state.step).toBe("detect");
      expect(state.blocker).toMatch(/No AI account was found/);
    }
    expect(setupState({ providers: [provider("unknown")], workspaces: [], preview: null }))
      .toEqual({ step: "detect", blocker: "Still checking your AI accounts..." });
  });

  it("asks for a workspace once a CLI is found, also one that is cooling down", () => {
    for (const status of ["healthy", "cooldown"] as const) {
      expect(setupState({ providers: [provider(status)], workspaces: [], preview: null }))
        .toEqual({ step: "workspace", blocker: null });
    }
  });

  it("blocks the first task on a dirty repository or without a usable membership", () => {
    const providers = [provider("healthy")];
    expect(setupState({ providers, workspaces, preview: null })).toEqual({ step: "task", blocker: null });
    expect(setupState({ providers, workspaces, preview: preview({}) })).toEqual({ step: "task", blocker: null });
    const dirty = setupState({ providers, workspaces, preview: preview({ dirtyRepo: true }) });
    expect(dirty.step).toBe("task");
    expect(dirty.blocker).toMatch(/commit or stash first/i);
    expect(setupState({ providers, workspaces, preview: preview({ selectedMembershipId: null }) }).blocker).toMatch(/No AI account is free/);
  });

  it("is done once the first task has started, whatever the CLIs do next", () => {
    expect(setupState({ providers: [provider("unavailable")], workspaces, preview: null, started: true }))
      .toEqual({ step: "done", blocker: null });
  });
});
