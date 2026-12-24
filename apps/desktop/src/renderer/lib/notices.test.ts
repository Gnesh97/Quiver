import { describe, expect, it } from "vitest";
import type { Event } from "@acp/shared";
import { taskNotices, upsertEvent } from "./notices.js";

const event = (id: number, type: Event["type"], payload: Event["payload"] = {}): Event =>
  ({ id, taskId: "t", runId: null, type, payload, logOffset: null, createdAt: "2026-01-01T00:00:00.000Z" });

describe("task notices", () => {
  it("shows warnings and what a merge left out, but not a merge without remarks", () => {
    expect(taskNotices([
      event(1, "task.warning", { summary: "not linked" }), event(2, "run.output", { summary: "noise" }),
      event(3, "merge.completed"), event(4, "merge.completed", { summary: "saved to x" })
    ])).toEqual([{ id: 1, text: "not linked" }, { id: 4, text: "saved to x" }]);
  });

  it("keeps events in order and only once", () => {
    const [a, b] = [event(1, "task.warning"), event(2, "task.warning")];
    expect(upsertEvent(upsertEvent([b], a), b)).toEqual([a, b]);
  });
});
