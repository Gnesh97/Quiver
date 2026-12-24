import { useEffect, useRef, useState } from "react";
import { TASK_PROFILES } from "@acp/shared";
import type { TaskProfileId, Workspace } from "@acp/shared";

export interface CommandPaletteProps {
  workspaces: Workspace[];
  onSelectWorkspace: (id: string) => void;
  onSelectProfile: (id: TaskProfileId) => void;
  onOpenVsCode: () => void;
  onToggleTerminal: () => void;
  onCheckHealth: () => void;
  canOpenWorktree: boolean;
  onClose: () => void;
}

export function CommandPalette(props: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const actions = [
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
      { label: "Open in VS Code", run: props.onOpenVsCode, key: "vscode" },
      { label: "Show or hide the terminal", run: props.onToggleTerminal, key: "terminal" }
    ] : []),
    { label: "Check AI accounts again", run: props.onCheckHealth, key: "health" }
  ];
  const filtered = actions.filter((action) => action.label.toLowerCase().includes(query.toLowerCase()));
  const activeIndex = Math.min(index, Math.max(0, filtered.length - 1));

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    inputRef.current?.focus();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    listRef.current?.children[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  function execute(action: (typeof actions)[number]) {
    action.run();
    props.onClose();
  }

  return (
    <dialog
      ref={dialogRef}
      aria-label="Command palette"
      className="fixed top-24 left-1/2 m-0 w-11/12 max-w-lg -translate-x-1/2 rounded-lg border border-border bg-background text-foreground shadow-2xl backdrop:bg-black/60"
      onCancel={(event) => { event.preventDefault(); props.onClose(); }}
      onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const next = Math.max(0, Math.min(filtered.length - 1, activeIndex + (event.key === "ArrowDown" ? 1 : -1)));
          setIndex(next);
          if (event.target !== inputRef.current) (listRef.current?.children[next] as HTMLElement | undefined)?.focus();
        } else if (event.key === "Enter" && event.target === inputRef.current) {
          event.preventDefault();
          const action = filtered[activeIndex];
          if (action) execute(action);
        }
      }}
    >
      <div className="p-3">
        <input
          ref={inputRef}
          aria-label="Search commands"
          value={query}
          onChange={(event) => { setQuery(event.target.value); setIndex(0); }}
          placeholder="Search commands..."
          className="mb-2 w-full rounded-md border border-border bg-card px-3 py-2 text-foreground outline-none focus:border-border"
        />
        <div ref={listRef} className="max-h-72 overflow-y-auto">
          {filtered.map((action, actionIndex) => (
            <button
              key={action.key}
              className={`block w-full break-words rounded-md px-3 py-2 text-left text-sm ${actionIndex === activeIndex ? "bg-secondary text-foreground" : "text-foreground hover:bg-card"}`}
              onFocus={() => setIndex(actionIndex)}
              onClick={() => execute(action)}
            >
              {action.label}
            </button>
          ))}
          {filtered.length === 0 && <p className="px-3 py-2 text-sm text-muted-foreground">No commands found.</p>}
        </div>
      </div>
    </dialog>
  );
}
