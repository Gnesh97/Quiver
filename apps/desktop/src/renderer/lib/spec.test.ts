import { describe, expect, it } from "vitest";
import { initialSelectionState, type Artifact, type Task } from "@acp/shared";
import { afterKeys, pinnedSpecId, resolvedInputs, taskBadges, unresolvedRedFlags, upsertSpec } from "./spec.js";

const spec = (status: string, taskIds: Record<string, string> = {}) =>
  ({ id: "art_1", payload: { status, taskIds } }) as unknown as Artifact;
const task = (id: string, patch: Partial<Task>) =>
  ({ id, prompt: `${id} title\n\n# Spec`, status: "queued", dependsOn: [], mergeQueuedAt: null, ...patch }) as Task;

describe("red flags", () => {
  const assumptions = [{ id: "a", redFlag: true }, { id: "b", redFlag: false }, { id: "c", redFlag: true }];

  it("stays unresolved until every red row has non-blank text", () => {
    expect(unresolvedRedFlags(assumptions, {})).toBe(2);
    expect(unresolvedRedFlags(assumptions, { a: "yes", c: "  " })).toBe(1);
    expect(unresolvedRedFlags(assumptions, { a: "yes", c: "no" })).toBe(0);
  });

  it("does not send blank resolutions, which the daemon rejects", () => {
    expect(resolvedInputs({ a: " yes ", b: "  " })).toEqual({ a: "yes" });
  });
});

describe("afterKeys", () => {
  it("marks serialized edges", () => {
    expect(afterKeys({ dependsOn: ["api", "ui"], serializedAfter: ["ui"] })).toBe("after: api, ui (serialized)");
    expect(afterKeys({ dependsOn: [], serializedAfter: [] })).toBe("");
  });
});

describe("taskBadges", () => {
  it("names unfinished dependencies of a queued task", () => {
    const tasks = [task("t1", { status: "done" }), task("t2", { status: "running" })];
    expect(taskBadges(task("t3", { dependsOn: ["t1", "t2"] }), tasks)).toEqual(["bekliyor: t2 title"]);
    expect(taskBadges(task("t3", { status: "running", dependsOn: ["t2"] }), tasks)).toEqual([]);
  });

  it("explains a queued spec task that nothing in the graph holds back", () => {
    const idle = ["bekliyor: commit edilmemiş değişiklik veya boş slot yok"];
    const parent = task("t1", { status: "done" });
    expect(taskBadges(task("t2", { specArtifactId: "art_1" }), [])).toEqual(idle);
    expect(taskBadges(task("t2", { specArtifactId: "art_1", dependsOn: ["t1"] }), [parent])).toEqual(idle);
    expect(taskBadges(task("t2", { specArtifactId: "art_1", dependsOn: ["t1"] }), [{ ...parent, status: "failed" }])).toEqual(["bekliyor: t1 title"]);
    expect(taskBadges(task("t2", { specArtifactId: null }), [])).toEqual([]);
    expect(taskBadges(task("t2", { specArtifactId: "art_1", status: "running" }), [])).toEqual([]);
  });

  it("flags queued and in-progress merges", () => {
    expect(taskBadges(task("t", { status: "verifying", mergeQueuedAt: "2026-01-01T00:00:00.000Z" }), [])).toEqual(["merge sırasında"]);
  });
});

describe("pinnedSpecId", () => {
  const list = (...ids: string[]) => ids.map((id) => ({ id }) as Artifact);

  it("keeps the first shown spec when another one arrives", () => {
    const first = pinnedSpecId(null, list("a"));
    expect(first).toBe("a");
    expect(pinnedSpecId(first, list("a", "b"))).toBe("a");
  });

  it("starts at the latest spec and replaces a selection that is gone", () => {
    expect(pinnedSpecId(null, list("a", "b"))).toBe("b");
    expect(pinnedSpecId("x", list("a"))).toBe("a");
    expect(pinnedSpecId(null, [])).toBeNull();
  });
});

describe("upsertSpec", () => {
  it("keeps the specs in order of age when a live update arrives before the list", () => {
    const aged = (id: string, createdAt: string) => ({ ...spec("running"), id, createdAt }) as Artifact;
    const [first, second, live] = [aged("a", "2026-01-01"), aged("b", "2026-01-02"), aged("c", "2026-01-03")];
    expect([first!, second!, live!].reduce(upsertSpec, [live!]).map((s) => s.id)).toEqual(["a", "b", "c"]);
  });

  it("never lets a late HTTP response move a spec backwards", () => {
    expect(upsertSpec([spec("failed")], spec("running"))).toEqual([spec("failed")]);
    expect(upsertSpec([spec("approved", { a: "t1" })], spec("approved"))).toEqual([spec("approved", { a: "t1" })]);
    expect(upsertSpec([spec("running")], spec("awaiting_approval"))).toEqual([spec("awaiting_approval")]);
    expect(upsertSpec([], spec("running"))).toEqual([spec("running")]);
  });
});

it("lets a paused pass resume without going backwards from approval", () => {
  const running = spec("running");
  expect(upsertSpec([spec("awaiting_model")], running)).toEqual([running]);
  expect(upsertSpec([spec("awaiting_approval")], spec("awaiting_model"))).toEqual([spec("awaiting_approval")]);
});

it("keeps the resumed spec when an older quota pause arrives", () => {
  const paused = spec("awaiting_model");
  const resumed = { ...spec("running"), payload: { ...spec("running").payload, selectionState: { ...initialSelectionState(), revision: 1 } } };
  expect(upsertSpec([resumed], paused)).toEqual([resumed]);
});
