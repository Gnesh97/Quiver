import { useLayoutEffect, useRef } from "react";
import { Command } from "cmdk";
import { keys } from "@/components/Hint";
import { TASK_PROFILES } from "@acp/shared";
import type { TaskProfileId, Workspace } from "@acp/shared";

export interface CommandPaletteProps {
  workspaces: Workspace[];
  onSelectWorkspace: (id: string) => void;
  onAddWorkspace?: () => void;
  onSelectProfile: (id: TaskProfileId) => void;
  onOpenVsCode: () => void;
  onToggleTerminal?: () => void;
  onCheckHealth: () => void;
  /** Absent while there is no project to chat about. */
  onNewChat?: () => void;
  onToggleChanges?: () => void;
  onToggleSidebar: () => void;
  onOpenSettings: () => void;
  canOpenWorktree: boolean;
  onClose: () => void;
}

export function CommandPalette(props: CommandPaletteProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const actions = [
    ...(props.onNewChat ? [{ key: "new-chat", label: "New chat", run: props.onNewChat }] : []),
    ...(props.onAddWorkspace ? [{ key: "add-project", label: "Add project", run: props.onAddWorkspace }] : []),
    ...props.workspaces.map((workspace) => ({
      key: `workspace:${workspace.id}`,
      label: `Project: ${workspace.name} (${workspace.rootPath})`,
      run: () => props.onSelectWorkspace(workspace.id)
    })),
    ...Object.values(TASK_PROFILES).map((profile) => ({
      key: `profile:${profile.id}`,
      label: `New task: ${profile.label}`,
      run: () => props.onSelectProfile(profile.id)
    })),
    ...(props.canOpenWorktree ? [
      { label: "Open in editor", run: props.onOpenVsCode, key: "vscode" },
      ...(props.onToggleTerminal ? [{ label: "Show or hide the terminal", run: props.onToggleTerminal, key: "terminal", shortcut: keys("J") }] : [])
    ] : []),
    ...(props.onToggleChanges ? [{ label: "Show or hide changes", run: props.onToggleChanges, key: "changes" }] : []),
    { label: "Show or hide the sidebar", run: props.onToggleSidebar, key: "sidebar", shortcut: keys("B") },
    { label: "Open settings", run: props.onOpenSettings, key: "settings" },
    { label: "Check AI accounts again", run: props.onCheckHealth, key: "health" }
  ];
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
      onCancel={(event) => { event.preventDefault(); props.onClose(); }}
      onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}
    >
      <Command label="Commands">
        <Command.Input ref={inputRef} aria-label="Search commands" placeholder="Search commands..."
          className="w-full border-b bg-transparent px-4 py-3 outline-none focus-visible:border-ring placeholder:text-muted-foreground" />
        <Command.List className="q-scroll max-h-72 overflow-y-auto p-2">
          <Command.Empty className="px-3 py-2 text-muted-foreground">No commands found.</Command.Empty>
          {actions.map((action) => (
            <Command.Item key={action.key} value={action.label} onSelect={() => { action.run(); props.onClose(); }}
              className="flex cursor-pointer items-center gap-3 rounded-md px-3 py-2 data-[selected=true]:bg-accent active:scale-[0.97] active:[scale:none]! active:transform-[scale(0.97)] transition-[background-color,color,transform] duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)]">
              <span className="min-w-0 flex-1 break-words">{action.label}</span>
              {"shortcut" in action && <kbd className="shrink-0 font-sans text-xs text-muted-foreground">{action.shortcut}</kbd>}
            </Command.Item>
          ))}
        </Command.List>
      </Command>
    </dialog>
  );
}
