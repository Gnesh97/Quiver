import { PanelLeft, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Hint, keys } from "@/components/Hint";

/** The window's own title bar. On Windows and Linux the window buttons are drawn over its right end. */
export function TitleBar({ onOpenPalette, onToggleSidebar, sidebarOpen, children }: {
  onOpenPalette: () => void;
  onToggleSidebar: () => void;
  sidebarOpen: boolean;
  children?: React.ReactNode;
}) {
  const isMac = window.acpBridge.platform === "darwin";
  return (
    <header className="app-drag h-9 shrink-0 bg-frame border-b border-white/[0.06]">
      <div className="grid h-full grid-cols-[1fr_auto_1fr] items-center gap-2 px-2"
        style={{ width: "env(titlebar-area-width, 100%)", maxWidth: "100%", marginLeft: "env(titlebar-area-x, 0px)", ...(isMac ? { paddingLeft: 76 } : {}) }}>
        <div className="app-no-drag justify-self-start">
          <Hint label="Show or hide the sidebar" shortcut={keys("B")}>
            <Button variant="ghost" size="icon-xs" aria-label="Sidebar" aria-pressed={sidebarOpen} onClick={onToggleSidebar}><PanelLeft aria-hidden="true" /></Button>
          </Hint>
        </div>
        <button type="button" onClick={onOpenPalette}
          className="app-no-drag flex h-6 w-[min(22rem,40vw)] items-center justify-center gap-2 rounded-md border bg-surface surface-highlight border-white/[0.08] text-xs text-muted-foreground transition-[color,background-color,border-color,transform] duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] active:scale-none! active:transform-[scale(0.97)] hover:border-white/[0.14] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
          <Search aria-hidden="true" className="size-3.5" />
          <span>Search or jump...</span>
          <Kbd>{keys("K")}</Kbd>
        </button>
        <div className="app-no-drag justify-self-end">{children}</div>
      </div>
    </header>
  );
}
