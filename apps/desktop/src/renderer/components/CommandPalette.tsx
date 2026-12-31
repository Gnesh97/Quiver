import { useLayoutEffect, useRef } from "react";
import { Command } from "cmdk";
import { keys } from "@/components/Hint";
import { paletteActions, type PaletteAction, type PaletteInput } from "@/lib/palette";

const shortcuts: Record<string, string> = { terminal: "J", sidebar: "B" };

export function CommandPalette({ onClose, ...input }: PaletteInput & { onClose: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const groups = new Map<PaletteAction["group"], PaletteAction[]>();
  for (const action of paletteActions(input)) {
    const group = groups.get(action.group);
    if (group) group.push(action);
    else groups.set(action.group, [action]);
  }

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    inputRef.current?.focus();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-label="Command palette"
      className="fixed top-24 left-1/2 m-0 w-11/12 max-w-lg -translate-x-1/2 rounded-lg border border-white/[0.11] bg-canvas text-popover-foreground shadow-2xl surface-highlight [&]:[box-shadow:var(--highlight-top),var(--tw-shadow)] backdrop:bg-black/55 transition-none animate-none"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <Command label="Commands">
        <Command.Input ref={inputRef} aria-label="Search commands" placeholder="Search commands..."
          className="w-full border-b bg-transparent px-4 py-3 outline-none focus-visible:border-ring placeholder:text-muted-foreground" />
        <Command.List className="q-scroll max-h-72 overflow-y-auto p-2">
          <Command.Empty className="px-3 py-2 text-muted-foreground">No commands found.</Command.Empty>
          {[...groups].map(([group, actions]) => (
            <Command.Group key={group} heading={group}
              className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:text-muted-foreground">
              {actions.map((action) => {
                const shortcut = shortcuts[action.key];
                return (
                  <Command.Item key={action.key} value={action.key} keywords={[action.label, group, action.search ?? ""]}
                    onSelect={() => { dialogRef.current?.close(); onClose(); action.run(); }}
                    className="flex cursor-pointer items-center gap-3 rounded-md px-3 py-2 data-[selected=true]:bg-accent">
                    <span className="min-w-0 flex-1 break-words">{action.label}</span>
                    {shortcut && <kbd className="shrink-0 font-sans text-xs text-muted-foreground">{keys(shortcut)}</kbd>}
                  </Command.Item>
                );
              })}
            </Command.Group>
          ))}
        </Command.List>
      </Command>
    </dialog>
  );
}
