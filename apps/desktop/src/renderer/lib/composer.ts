import type { ChatSession, QueuedChatMessage, TaskStatus } from "@acp/shared";
import { joinDraft, splitDraft } from "./attachments";

export type ComposerMode = "chat" | "chatBusy" | "newTask" | "guide";

export function queuedNoteProblem(status: TaskStatus | undefined, skillCount: number, hasOverride: boolean): string | null {
  return status === "queued" && (skillCount > 0 || hasOverride)
    ? "Queued notes accept text only. Wait until the task starts to send this draft with its model or skills."
    : null;
}

export function composerMode(state: { view: "chat" | "task"; chatStatus?: ChatSession["status"]; taskStatus?: TaskStatus }): ComposerMode {
  if (state.view === "chat") return state.chatStatus === "running" || state.chatStatus === "awaiting_model" ? "chatBusy" : "chat";
  return state.taskStatus === "running" || state.taskStatus === "queued" ? "guide" : "newTask";
}

/** One box per thing being written, so text for one is never shown or sent as another. */
export function draftKey({ mode, chatId, taskId, workspaceId }: { mode: ComposerMode; chatId?: string; taskId?: string | null; workspaceId: string }): string {
  if (mode === "guide") return `guide:${taskId}`;
  if (mode === "newTask") return `task:${workspaceId}`;
  return `chat:${chatId ?? `new:${workspaceId}`}`;
}

export type Drafts = Record<string, string>;

/** The second draft after the first, with the files of both at the end. */
const join = (first: string, second: string) => {
  if (!second.trim()) return first;
  const [a, b] = [splitDraft(first), splitDraft(second)];
  return joinDraft([a.text, b.text].filter((text) => text.trim()).join("\n\n"), [...a.refs, ...b.refs]);
};

/** Empties a box after its text went out, unless the user has typed something else meanwhile. */
export function clearSent(drafts: Drafts, key: string, sent: string): Drafts {
  return drafts[key]?.trim() === sent.trim() ? { ...drafts, [key]: "" } : drafts;
}

export function restoreFailed(drafts: Drafts, key: string, sent: string): Drafts {
  return { ...drafts, [key]: join(sent, drafts[key] ?? "") };
}

/** A choice made before the chat existed goes to it, so no other chat shows it. */
export function moveChoice<T>(choices: Record<string, T>, from: string, to: string): Record<string, T> {
  if (!(from in choices)) return choices;
  const { [from]: choice, ...rest } = choices;
  return { ...rest, [to]: choice as T };
}

export function moveDraft(drafts: Drafts, from: string, to: string): Drafts {
  const text = drafts[from] ?? "";
  if (!text.trim()) return drafts;
  const there = drafts[to] ?? "";
  return { ...drafts, [from]: "", [to]: there.trim() ? join(there, text) : text };
}

/** The box changed meaning under a user who was writing: same task changed state, or a task started. */
export function boxSwapped(before: BoxState, after: BoxState): boolean {
  const kinds: ComposerMode[] = ["guide", "newTask"];
  return (before.taskId === after.taskId || after.mode === "guide") && before.mode !== after.mode && kinds.includes(before.mode) &&
    kinds.includes(after.mode) && before.value.trim() !== "";
}

type BoxState = { taskId: string | null; mode: ComposerMode; value: string };

export function modelDraftKey(workspaceId: string, kind: "lead" | "worker" | "task" | "note" | "spec" | "rewind" | "issue", id?: string | null): string {
  return JSON.stringify([workspaceId, kind, id]);
}

/** A message taken back from the queue goes in front of the draft. `null`: it was already sent. */
export function withRemoved(drafts: Drafts, key: string, removed: QueuedChatMessage | null): Drafts {
  return removed ? restoreFailed(drafts, key, removed.content) : drafts;
}
