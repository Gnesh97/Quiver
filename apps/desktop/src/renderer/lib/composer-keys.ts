export interface HistoryState {
  index: number | null;
  draft: string;
}

export function historyStep(entries: string[], state: HistoryState, direction: "up" | "down", current: string): { text: string; state: HistoryState } | null {
  const index = state.index !== null && current === entries[state.index] ? state.index : null;
  if (index === null) {
    if (direction === "down" || current !== "" || !entries.length) return null;
    return { text: entries[entries.length - 1]!, state: { index: entries.length - 1, draft: current } };
  }

  const next = index + (direction === "up" ? -1 : 1);
  if (next < 0) return null;
  if (next === entries.length) return { text: state.draft, state: { index: null, draft: state.draft } };
  return { text: entries[next]!, state: { ...state, index: next } };
}

interface FocusContext {
  inEditable: boolean;
  inTerminal: boolean;
  modalOpen: boolean;
}

export function canFocusComposer(e: FocusContext): boolean {
  return !e.inEditable && !e.inTerminal && !e.modalOpen;
}

export function redirectsToComposer(e: FocusContext & {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  altGraph: boolean;
  isComposing: boolean;
}): boolean {
  return e.key.length === 1 && e.key !== " " && !/\p{Cc}/u.test(e.key)
    && !e.metaKey && (e.altGraph || (!e.ctrlKey && !e.altKey))
    && !e.isComposing && canFocusComposer(e);
}

/** Oldest first. A note to a running agent has none: another task's prompt must not be sent to it. */
export function promptHistory({ view, mode, workspaceId, messages, tasks }: {
  view: string;
  mode: string;
  workspaceId: string;
  messages: readonly { role: string; content: string }[];
  tasks: readonly { workspaceId: string; prompt: string; createdAt: string }[];
}): string[] {
  if (view === "chat") return messages.filter((message) => message.role === "user").map((message) => message.content);
  if (mode !== "newTask") return [];
  return tasks.filter((task) => task.workspaceId === workspaceId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((task) => task.prompt);
}

/** In a box of several rows Up and Down move the caret until it reaches the start or the end. */
export function canRecall(direction: "up" | "down", box: { selectionStart: number; selectionEnd: number; length: number; oneRow: boolean }): boolean {
  return box.oneRow || (direction === "up" ? box.selectionStart === 0 : box.selectionEnd === box.length);
}
