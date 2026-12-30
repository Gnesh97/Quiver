import { expect, it } from "vitest";
import { igorEvents } from "./igor-events";

const initial = {
  workspace: "one", chat: "a", empty: false,
  tasks: [{ id: "t", status: "running" }],
  checks: [{ id: "c", status: "running" }]
};

it("does not replay old failures or celebrations on hydration or navigation", () => {
  const history = { ...initial, tasks: [{ id: "t", status: "done" }], checks: [{ id: "c", status: "failed" }] };
  expect(igorEvents(null, history)).toEqual({});
  expect(igorEvents(initial, { ...history, chat: "b" })).toEqual({});
  expect(igorEvents(initial, { ...history, workspace: "two" })).toEqual({});
  expect(igorEvents(history, history)).toEqual({});
});

it("emits a single pulse on a task result, merge, failed check or empty chat entry", () => {
  const ready = { ...initial, tasks: [{ id: "t", status: "ready_to_merge" }] };
  expect(igorEvents(initial, ready)).toEqual({ completed: true });
  expect(igorEvents(ready, { ...initial, tasks: [{ id: "t", status: "done" }] })).toEqual({ completed: true });
  expect(igorEvents(initial, { ...initial, tasks: [{ id: "t", status: "failed" }] })).toEqual({ failed: true });
  expect(igorEvents(initial, { ...initial, checks: [{ id: "c", status: "failed" }] })).toEqual({ failed: true });
  const empty = { ...initial, empty: true };
  expect(igorEvents(null, empty)).toEqual({ greeting: true });
  expect(igorEvents(empty, empty)).toEqual({});
});

it("reports a failed manual verification once even if the task status stays the same", () => {
  const failed = { ...initial, verificationFailure: { workspace: "one" } };
  expect(igorEvents(initial, failed)).toEqual({ failed: true });
  expect(igorEvents(failed, failed)).toEqual({});
});

it("distinguishes cancelled merges from a passed check and a landed merge", () => {
  const checking = { ...initial, tasks: [{ id: "t", status: "verifying" }] };
  const merging = { ...initial, tasks: [{ id: "t", status: "verifying", mergeQueuedAt: "2026-01-01T00:00:00Z" }] };
  const ready = { ...initial, tasks: [{ id: "t", status: "ready_to_merge" }] };
  expect(igorEvents(merging, ready)).toEqual({});
  expect(igorEvents(checking, ready)).toEqual({ completed: true });
  expect(igorEvents(merging, { ...initial, tasks: [{ id: "t", status: "done" }] })).toEqual({ completed: true });
});
