export type Shortcut = "palette" | "sidebar" | "terminal";

const KEYS: Record<string, Shortcut> = { k: "palette", b: "sidebar", j: "terminal" };

export function shortcutFor(event: { key: string; ctrlKey: boolean; metaKey: boolean; inTerminal: boolean; modalOpen: boolean }): Shortcut | null {
  // Inside the terminal these are shell keys.
  if (event.inTerminal || !(event.ctrlKey || event.metaKey)) return null;
  const shortcut = KEYS[event.key.toLowerCase()] ?? null;
  return event.modalOpen && shortcut !== "palette" ? null : shortcut;
}
