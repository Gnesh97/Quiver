export type Shortcut = "palette" | "sidebar" | "terminal" | "find";

const KEYS: Record<string, Shortcut> = { k: "palette", b: "sidebar", j: "terminal", f: "find" };

export function shortcutFor(event: { key: string; ctrlKey: boolean; metaKey: boolean; inTerminal: boolean; modalOpen: boolean; unsaved: boolean }): Shortcut | null {
  // Inside the terminal these are shell keys.
  if (event.inTerminal || !(event.ctrlKey || event.metaKey)) return null;
  const shortcut = KEYS[event.key.toLowerCase()] ?? null;
  // The commands of the palette lead away from the dialog that holds the changes.
  if (event.unsaved && shortcut === "palette") return null;
  return event.modalOpen && shortcut !== "palette" ? null : shortcut;
}
