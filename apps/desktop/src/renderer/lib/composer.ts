import type { ChatSession, TaskStatus } from "@acp/shared";

export type ComposerMode = "chat" | "chatBusy" | "newTask" | "guide";

export function composerMode(state: { view: "chat" | "task"; chatStatus?: ChatSession["status"]; taskStatus?: TaskStatus }): ComposerMode {
  if (state.view === "chat") return state.chatStatus === "running" ? "chatBusy" : "chat";
  return state.taskStatus === "running" ? "guide" : "newTask";
}
