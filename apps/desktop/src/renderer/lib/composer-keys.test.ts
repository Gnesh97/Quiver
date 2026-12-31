import { expect, it } from "vitest";
import { canRecall, historyStep, promptHistory, redirectsToComposer } from "./composer-keys";

it("walks back and returns to what was typed", () => {
  const up = historyStep(["a", "b"], { index: null, draft: "" }, "up", "")!;
  expect(up.text).toBe("b");
  expect(historyStep(["a", "b"], up.state, "down", "b")!.text).toBe("");
});

it("leaves a box with text alone", () => {
  expect(historyStep(["a"], { index: null, draft: "" }, "up", "half written")).toBeNull();
});

it("stops at the oldest entry and walks forward to the draft", () => {
  const entries = ["a", "b"];
  const newest = historyStep(entries, { index: null, draft: "" }, "up", "")!;
  const oldest = historyStep(entries, newest.state, "up", "b")!;
  expect(oldest.text).toBe("a");
  expect(historyStep(entries, oldest.state, "up", "a")).toBeNull();
  expect(historyStep(entries, oldest.state, "down", "a")).toEqual(newest);
  expect(historyStep(entries, newest.state, "down", "b")).toEqual({ text: "", state: { index: null, draft: "" } });
});

it("ignores down before walking and up with no entries", () => {
  const initial = { index: null, draft: "" };
  expect(historyStep(["a"], initial, "down", "")).toBeNull();
  expect(historyStep([], initial, "up", "")).toBeNull();
});

it("stops walking when recalled text is edited", () => {
  const state = { index: 0, draft: "" };
  expect(historyStep(["a"], state, "down", "ab")).toBeNull();
  expect(historyStep(["a"], state, "up", "ab")).toBeNull();
  expect(historyStep(["a"], state, "up", "")?.text).toBe("a");
});

const base = {
  key: "a", ctrlKey: false, metaKey: false, altKey: false, altGraph: false,
  isComposing: false, inEditable: false, inTerminal: false, modalOpen: false
};

it.each([
  [{}, true], [{ key: "@", ctrlKey: true, altKey: true, altGraph: true }, true],
  [{ key: "k", ctrlKey: true }, false], [{ inEditable: true }, false], [{ inTerminal: true }, false],
  [{ modalOpen: true }, false], [{ isComposing: true }, false], [{ key: "Enter" }, false], [{ key: " " }, false],
  [{ key: "PageUp" }, false], [{ key: "PageDown" }, false], [{ key: "Home" }, false], [{ key: "End" }, false], [{ key: "ArrowUp" }, false],
  [{ altKey: true }, false], [{ metaKey: true, altGraph: true }, false], [{ key: "\t" }, false]
])("%o -> %s", (patch, expected) => expect(redirectsToComposer({ ...base, ...patch })).toBe(expected));

it("offers task prompts only to a new task, never to a note for a running agent", () => {
  const input = {
    view: "task" as const, mode: "newTask" as const, workspaceId: "w",
    messages: [{ role: "user" as const, content: "chat" }],
    tasks: [
      { workspaceId: "w", prompt: "second", createdAt: "2026-01-02" },
      { workspaceId: "w", prompt: "first", createdAt: "2026-01-01" },
      { workspaceId: "other", prompt: "elsewhere", createdAt: "2026-01-01" }
    ]
  };
  expect(promptHistory(input)).toEqual(["first", "second"]);
  expect(promptHistory({ ...input, mode: "guide" })).toEqual([]);
  expect(promptHistory({ ...input, view: "chat", mode: "chat" })).toEqual(["chat"]);
});

it("leaves Up and Down to the caret inside a wrapped or multi-line prompt", () => {
  const end = { selectionStart: 40, selectionEnd: 40, length: 40 };
  expect(canRecall("up", { ...end, oneRow: false })).toBe(false);
  expect(canRecall("up", { selectionStart: 0, selectionEnd: 0, length: 40, oneRow: false })).toBe(true);
  expect(canRecall("down", { ...end, oneRow: false })).toBe(true);
  expect(canRecall("down", { selectionStart: 3, selectionEnd: 3, length: 40, oneRow: false })).toBe(false);
  expect(canRecall("up", { ...end, oneRow: true })).toBe(true);
});
