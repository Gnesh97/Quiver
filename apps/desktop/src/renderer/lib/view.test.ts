import { describe, expect, it } from "vitest";
import type { ChatSession, Task } from "@acp/shared";
import { clampPanelWidth, inspectorReducer, isInspectorVisible, isOverlayWindow, sidebarRows, taskInWorkspace, toastFor } from "./view";

const chat = (id: string, createdAt: string, workspaceId = "w") => ({ id, createdAt, workspaceId }) as ChatSession;
const task = (id: string, createdAt: string, chatSessionId: string | null = null, workspaceId = "w") =>
  ({ id, createdAt, chatSessionId, workspaceId }) as Task;

describe("sidebarRows", () => {
  it("hides archived chat and quick tasks but keeps the chat", () => {
    const archivedAt = "2026-12-31T00:00:00.000Z";
    const rows = sidebarRows([chat("c", "1")], [
      { ...task("a", "1", "c"), archivedAt },
      { ...task("b", "2"), archivedAt }
    ], "w");
    expect(rows.chats).toEqual([{ chat: chat("c", "1"), tasks: [] }]);
    expect(rows.quickTasks).toEqual([]);
    expect(rows.archived.map((t) => t.id)).toEqual(["b", "a"]);
  });
  it("nests tasks under their chat and keeps the rest as quick tasks, newest first", () => {
    const rows = sidebarRows(
      [chat("c1", "1"), chat("c2", "2"), chat("other", "3", "x")],
      [task("a", "1", "c1"), task("b", "2"), task("orphan", "3", "gone"), task("foreign", "4", null, "x")],
      "w"
    );
    expect(rows.chats.map((row) => [row.chat.id, row.tasks.map((t) => t.id)])).toEqual([["c2", []], ["c1", ["a"]]]);
    expect(rows.quickTasks.map((t) => t.id)).toEqual(["orphan", "b"]);
  });
});

describe("Changes panel", () => {
  it.each([
    [true, "chat", true],
    [true, "task", true],
    [true, "specs", false],
    [false, "chat", false],
    [false, "task", false],
  ] as const)("with open=%s in %s, visibility is %s", (open, view, visible) => {
    expect(isInspectorVisible(open, view)).toBe(visible);
  });

  it("stays closed until the user asks for it", () => {
    const closed = { open: false };
    expect(inspectorReducer(closed, "appStart").open).toBe(false);
    expect(inspectorReducer(closed, "userSelectsTask").open).toBe(true);
    expect(inspectorReducer({ open: true }, "newChat").open).toBe(false);
    expect(inspectorReducer(closed, "toggle").open).toBe(true);
    expect(inspectorReducer({ open: true }, "toggle").open).toBe(false);
  });

  it("keeps room for the sidebar and the conversation", () => {
    expect(clampPanelWidth(100, 1600)).toBe(360);
    expect(clampPanelWidth(2000, 1600)).toBe(1600 - 248 - 480);
    expect(clampPanelWidth(500, 1600)).toBe(500);
  });

  it("lies over the conversation in a narrow window", () => {
    expect(isOverlayWindow(1027)).toBe(true);
    expect(isOverlayWindow(1028)).toBe(false);
    expect(clampPanelWidth(2000, 900)).toBe(900 - 248);
  });
});

describe("toastFor", () => {
  it("gives the same message the same toast and keeps the raw text for the details", () => {
    expect(toastFor("boom")).toEqual(toastFor("boom"));
    expect(toastFor("boom")).toMatchObject({ id: "boom", title: "Something went wrong", details: "boom" });
  });
});

describe("taskInWorkspace", () => {
  const tasks = [{ id: "a", workspaceId: "one" }, { id: "b", workspaceId: "two" }];
  it("keeps a task of the shown project", () => expect(taskInWorkspace(tasks, "a", "one")).toBe("a"));
  it("drops a task of another project, so Stop cannot reach it", () => expect(taskInWorkspace(tasks, "a", "two")).toBeNull());
  it("has nothing to keep without a selection", () => expect(taskInWorkspace(tasks, null, "one")).toBeNull());
});
