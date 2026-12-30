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
