import { describe, expect, it } from "vitest";
import type { ProviderState, Task } from "@acp/shared";
import { selectActiveWorkers, withRunProviders } from "./active-workers";

const start = "2026-01-01T00:00:00Z";
const old = "2025-12-31T23:59:59Z";
const recent = "2026-01-01T00:01:00Z";

function task(id: string, status: Task["status"], updatedAt = start): Task {
  return { id, status, updatedAt, workspaceId: "one" } as Task;
}

describe("selectActiveWorkers", () => {
  it.each([null, undefined, "", "other"])("returns an empty summary for %s", (workspaceId) => {
    expect(selectActiveWorkers([task("a", "running")], workspaceId)).toEqual({
      items: [],
      counts: { waiting: 0, working: 0, queued: 0, failed: 0, done: 0 },
      headline: "",
    });
  });

  it("filters by workspace and ignores unsupported statuses", () => {
    const tasks = [
      task("local", "queued"),
      { ...task("remote", "running"), workspaceId: "two" },
      task("draft", "draft" as Task["status"]),
      task("cancelled", "cancelled" as Task["status"]),
    ];
    expect(selectActiveWorkers(tasks, "one").items.map(({ task }) => task.id)).toEqual(["local"]);
  });

  it.each(["done", "ready_to_merge", "failed"] as const)("limits %s to the session", (status) => {
    const tasks = [task("old", status, old), task("tracked", status, old), task("boundary", status)];
    expect(selectActiveWorkers(tasks, "one").items).toEqual([]);
    const sessionTaskIds = new Set(["tracked"]);
    const ids = (sessionStartedAtMs?: number) =>
      selectActiveWorkers(tasks, "one", { sessionTaskIds, sessionStartedAtMs }).items.map(({ task }) => task.id);
    expect(ids()).toEqual(["tracked"]);
    expect(ids(Date.parse(start))).toEqual(["boundary", "tracked"]);
  });

  it("shows model waits before the underlying status", () => {
    const summary = selectActiveWorkers([task("a", "queued", old), task("b", "running")], "one", {
      waitingForModel: (id) => id === "a",
    });
    expect(summary.items.map(({ state }) => state)).toEqual(["needs_approval", "working"]);
    expect(summary.headline).toBe("1 waiting · 1 working");
  });

  it.each(["running", "queued"] as const)("shows steering only on the selected %s worker row", (status) => {
    const tasks = [task("a", status), task("b", "running", old)];
    const summary = selectActiveWorkers(tasks, "one", { steeringTaskId: "a" });
    expect(summary.items.find((item) => item.task.id === "a")?.statusLabel).toBe("Steering...");
    expect(summary.items.find((item) => item.task.id === "b")?.statusLabel).toBeUndefined();
    expect(summary.counts).toEqual(selectActiveWorkers(tasks, "one").counts);
  });

  it("shows each steering request when two workers receive notes at once", () => {
    const tasks = [task("a", "running"), task("b", "queued"), task("c", "running", old)];
    const summary = selectActiveWorkers(tasks, "one", { steeringTaskIds: new Set(["a", "b"]) });
    expect(summary.items.filter((item) => item.statusLabel === "Steering...").map((item) => item.task.id)).toEqual(["a", "b"]);
  });

  it("orders by state then newest update and counts every visible task", () => {
    const tasks = [
      task("done", "done", recent),
      task("failed", "failed", recent),
      task("queued", "queued", recent),
      task("running", "running", old),
      task("merge", "ready_to_merge"),
      task("verify", "verifying", recent),
      task("approval", "needs_approval", old),
    ];
    const summary = selectActiveWorkers(tasks, "one", { sessionStartedAtMs: Date.parse(old) });
    expect(summary.items.map(({ task }) => task.id)).toEqual([
      "approval", "verify", "running", "queued", "failed", "done", "merge",
    ]);
    expect(summary.counts).toEqual({ waiting: 1, working: 2, queued: 1, failed: 1, done: 2 });
    expect(summary.headline).toBe("1 waiting · 2 working · 1 queued · 1 failed · 2 done");
  });

  it("prefers the selected account and falls back to the provider name", () => {
    const providers = [
      { membershipId: "a", adapter: "Claude-CLI", label: "First" } as ProviderState,
      { membershipId: "b", adapter: "codex-cli", label: "Second" } as ProviderState,
    ];
    const tasks = [
      { ...task("a", "queued"), selectedMembershipId: "a", selectedProvider: "codex-cli" },
      { ...task("b", "queued"), selectedProvider: "CODEX-CLI" },
      { ...task("c", "queued"), selectedProvider: "Antigravity" },
      { ...task("d", "queued"), selectedProvider: "local-AGY" },
      task("e", "queued"),
      { ...task("f", "queued"), selectedProvider: "  Gemini CLI " },
    ];
    const { items, headline } = selectActiveWorkers(tasks, "one", { providers });
    expect(items.map(({ providerShort, providerLabel }) => [providerShort, providerLabel])).toEqual([
      ["CL", "First"], ["CX", "Second"], ["AG", null], ["AG", null], ["AI", null], ["GE", null],
    ]);
    expect(headline).toBe("6 queued");
  });
});

describe("withRunProviders", () => {
  it("names the provider that ran a task whose choice was left to Auto", () => {
    const summary = selectActiveWorkers([{ id: "t", workspaceId: "w", status: "running", updatedAt: "2026-01-01T00:00:00Z" } as never], "w");
    expect(summary.items[0]!.providerShort).toBe("AI");
    expect(withRunProviders(summary, { t: "codex-cli" }).items[0]!.providerShort).toBe("CX");
    expect(withRunProviders(summary, {}).items[0]!.providerShort).toBe("AI");
  });
});
