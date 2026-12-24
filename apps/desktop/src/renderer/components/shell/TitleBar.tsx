import { Search } from "lucide-react";

/** The window's own title bar. On Windows and Linux the window buttons are drawn over its right end. */
export function TitleBar({ onOpenPalette, children }: { onOpenPalette: () => void; children?: React.ReactNode }) {
  const isMac = window.acpBridge.platform === "darwin";
  return (
    <header className="app-drag h-9 shrink-0 border-b bg-sidebar">
      <div className="grid h-full grid-cols-[1fr_auto_1fr] items-center gap-2 px-2"
        style={{ width: "env(titlebar-area-width, 100%)", maxWidth: "100%", marginLeft: "env(titlebar-area-x, 0px)", ...(isMac ? { paddingLeft: 76 } : {}) }}>
        <span />
        <button type="button" onClick={onOpenPalette}
          className="app-no-drag flex h-6 w-[min(22rem,40vw)] items-center justify-center gap-2 rounded-md border bg-card text-xs text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
          <Search aria-hidden="true" className="size-3.5" />
          <span>Search or jump...</span>
          <kbd className="font-sans text-subtle-foreground">{isMac ? "⌘K" : "Ctrl+K"}</kbd>
        </button>
        <div className="app-no-drag justify-self-end">{children}</div>
      </div>
    </header>
  );
}
