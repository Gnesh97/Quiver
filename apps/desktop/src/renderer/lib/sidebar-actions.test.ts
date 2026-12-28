import { describe, expect, it } from "vitest";
import { deleteConfirmation, renameAction, renameValue, sidebarView, deletionPrompt } from "./sidebar-actions";

it("opens a nested task from chat and returns to chat when the selection disappears", () => {
  expect(sidebarView("chat", "selectTask")).toBe("task");
  expect(sidebarView("task", "removed")).toBe("chat");
});

it("asks for separate permissions based on the displayed snapshot", () => {
  const running = { status: "running", worktreePath: "folder" };
  expect(deletionPrompt([running]).confirmation).toEqual({ stopRunning: true, discardChanges: true });
  expect(deletionPrompt([{ ...running, status: "ready_to_merge" }]).confirmation.stopRunning).toBe(false);
  expect(deletionPrompt([running], "idle").message).toContain("1 running");
  expect(deletionPrompt([], "running").confirmation.stopRunning).toBe(true);
  expect(renameAction("blur", true)).toBe("none");
  expect(renameAction("blur", false)).toBe("save");
});

describe("sidebar actions", () => {
  it("saves only a changed non-empty title", () => {
    expect(renameValue("  New title ", "Old")).toBe("New title");
    expect(renameValue("  ", "Old")).toBeNull();
    expect(renameValue("Old", "Old")).toBeNull();
  });
  it("maps rename keys and blur after escape", () => {
    expect(renameAction("Enter")).toBe("save");
    expect(renameAction("Escape")).toBe("cancel");
    expect(renameAction("Tab")).toBe("none");
  });
  it("explains task deletion state", () => {
    expect(deleteConfirmation({ kind: "task", status: "running", worktreePath: null })).toContain("Stop running task");
    expect(deleteConfirmation({ kind: "task", status: "verifying", worktreePath: "x" })).toContain("unmerged changes");
    expect(deleteConfirmation({ kind: "task", status: "running", worktreePath: null })).not.toContain("unmerged");
    expect(deleteConfirmation({ kind: "task", status: "done", worktreePath: "x" })).toContain("discard its changes");
    expect(deleteConfirmation({ kind: "chat", taskCount: 2, running: 1, unmerged: 1 })).toContain("2 tasks");
  });
});
