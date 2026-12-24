import { describe, expect, it } from "vitest";
import type { InboxItem } from "@acp/shared";
import { approvalView } from "./approvals";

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
