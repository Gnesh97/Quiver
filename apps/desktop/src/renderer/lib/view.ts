import type { ChatSession, Task } from "@acp/shared";
import type { View } from "@/components/shell/Sidebar";
import { errorText } from "./copy";

export const SIDEBAR_WIDTH = 248;
export const DEFAULT_PANEL_WIDTH = 390;
const PANEL_MIN = 360;
const CANVAS_MIN = 480;

const newestFirst = (a: { createdAt: string }, b: { createdAt: string }) => b.createdAt.localeCompare(a.createdAt);

export function sidebarRows(chats: ChatSession[], tasks: Task[], workspaceId: string) {
  const all = tasks.filter((task) => task.workspaceId === workspaceId).sort(newestFirst);
  const own = all.filter((task) => !task.archivedAt);
  const rows = chats.filter((chat) => chat.workspaceId === workspaceId).sort(newestFirst)
    .map((chat) => ({ chat, tasks: own.filter((task) => task.chatSessionId === chat.id) }));
  const known = new Set(rows.map((row) => row.chat.id));
  return {
    chats: rows,
    quickTasks: own.filter((task) => !task.chatSessionId || !known.has(task.chatSessionId)),
    archived: all.filter((task) => task.archivedAt)
  };
}

/** A selected task must be one the sidebar shows: Stop and the Changes panel act on it. */
export function taskInWorkspace(tasks: Pick<Task, "id" | "workspaceId">[], taskId: string | null, workspaceId: string): string | null {
  return tasks.some((task) => task.id === taskId && task.workspaceId === workspaceId) ? taskId : null;
}

export type InspectorAction = "appStart" | "userSelectsTask" | "toggle" | "newChat";

export function inspectorReducer(state: { open: boolean }, action: InspectorAction): { open: boolean } {
  if (action === "toggle") return { open: !state.open };
  return { open: action === "userSelectsTask" };
}

export function isInspectorVisible(open: boolean, view: View): boolean {
  return open && view !== "specs";
}

/** Below this the panel cannot sit beside the sidebar and a readable conversation. */
export function isOverlayWindow(windowPx: number): boolean {
  return windowPx < SIDEBAR_WIDTH + CANVAS_MIN + PANEL_MIN - 60;
}

export function clampPanelWidth(px: number, windowPx: number): number {
  const max = isOverlayWindow(windowPx) ? windowPx - SIDEBAR_WIDTH : windowPx - SIDEBAR_WIDTH - CANVAS_MIN;
  return Math.round(Math.max(PANEL_MIN, Math.min(px, max)));
}

export function toastFor(raw: string): { id: string; title: string; description: string; details: string } {
  const { title, action, details } = errorText(raw);
  // The same message twice keeps one toast.
  return { id: raw, title, description: action, details };
}
