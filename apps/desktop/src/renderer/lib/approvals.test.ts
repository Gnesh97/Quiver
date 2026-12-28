import { describe, expect, it } from "vitest";
import type { InboxItem } from "@acp/shared";
import { approvalView, pendingApprovals, pendingQuota, shownIndex } from "./approvals";

const item = (kind: InboxItem["kind"], payload: Record<string, unknown> = {}): InboxItem => ({
  id: "i", taskId: "t", runId: null, kind, status: "pending", title: "raw title", detail: "raw detail", payload,
  resolutionNote: null, createdAt: "2026-12-24T00:00:00.000Z", resolvedAt: null
});
const labels = (view: ReturnType<typeof approvalView>) => [view.approve, view.reject];

describe("approvalView", () => {
  it("asks to allow or deny a permission", () => expect(labels(approvalView(item("permission")))).toEqual(["Allow", "Deny"]));
  it("offers another try for a repeated error", () => {
    const view = approvalView(item("doom_loop"));
    expect(view.title).toBe("Stuck on the same error");
    expect(labels(view)).toEqual(["Try again", "Stop task"]);
  });
  it("never calls accepting failed checks a retry", () => {
    const view = approvalView(item("verification_failed"));
    expect(view.title).toBe("Checks did not pass");
    expect(labels(view)).toEqual(["Accept anyway", "Reject changes"]);
    expect(view.consequence).toContain("ready to merge");
  });
  it("says that nothing changed instead of blaming checks", () => {
    const view = approvalView(item("verification_failed", { noChanges: true }));
    expect(view.title).toBe("Nothing was changed");
    expect(labels(view)).toEqual(["Accept anyway", "Stop task"]);
    expect(view.consequence).toContain("marks the task failed");
  });
  it("returns a fixed checkout to the merge queue", () => {
    const view = approvalView(item("merge_conflict", { retry: true }));
    expect(view.approve).toBe("Back to merge queue");
    expect(view.consequence).toContain("Fix it in your checkout first");
  });
  it("hands a real conflict to the agent", () => expect(approvalView(item("merge_conflict")).approve).toBe("Let the agent fix it"));
  it("always says what rejecting does", () => {
    for (const kind of ["permission", "doom_loop", "verification_failed", "merge_conflict"] as const) {
      expect(approvalView(item(kind)).consequence).toContain("marks the task failed");
    }
  });
});

const queued = (id: string, createdAt: string, status: InboxItem["status"] = "pending"): InboxItem =>
  ({ ...item("permission"), id, createdAt, status });

describe("approval queue", () => {
  it("lists only pending requests, oldest first", () => {
    const items = [queued("new", "2026-12-24T02:00:00.000Z"), queued("done", "2026-12-24T00:00:00.000Z", "approved"),
      queued("old", "2026-12-24T01:00:00.000Z")];
    expect(pendingApprovals(items).map((entry) => entry.id)).toEqual(["old", "new"]);
  });
  it("starts at the oldest request", () => expect(shownIndex([{ id: "a" }, { id: "b" }], null)).toBe(0));
  it("keeps showing the same request when an earlier one leaves the queue", () => {
    expect(shownIndex([{ id: "b" }, { id: "c" }], { id: "b", index: 1 })).toBe(0);
  });
  it("moves to the neighbour when the shown request is resolved", () => {
    expect(shownIndex([{ id: "a" }, { id: "c" }], { id: "b", index: 1 })).toBe(1);
    expect(shownIndex([{ id: "a" }], { id: "b", index: 1 })).toBe(0);
  });
});

it("never offers generic approval for a quota pause", () => {
  expect(pendingApprovals([item("quota_reached")])).toEqual([]);
});

it("a quota card cannot be approved without a model", () => {
  const pause = item("quota_reached");
  const resolved = { ...pause, id: "resolved", status: "approved" as const };
  expect(pendingQuota([resolved, item("permission"), pause], "t")).toBe(pause);
  expect(pendingQuota([pause], "other-task")).toBeUndefined();
  expect(() => approvalView(pause)).toThrow("A model must be chosen to continue.");
});
