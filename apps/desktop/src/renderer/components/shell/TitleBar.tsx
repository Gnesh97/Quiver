import { PanelLeft, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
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
      <div className="flex h-full items-center justify-between gap-2 px-2"
        style={{ width: "env(titlebar-area-width, 100%)", maxWidth: "100%", marginLeft: "env(titlebar-area-x, 0px)", ...(isMac ? { paddingLeft: 76 } : {}) }}>
        <div className="app-no-drag">
          <Hint label="Show or hide the sidebar" shortcut={keys("B")}>
            <Button variant="ghost" size="icon-xs" aria-label="Sidebar" aria-pressed={sidebarOpen} onClick={onToggleSidebar}><PanelLeft aria-hidden="true" /></Button>
          </Hint>
        </div>
        <div className="app-no-drag flex items-center gap-1">
          <Hint label="Search or jump" shortcut={`(${keys("K")})`}>
            <Button type="button" variant="ghost" size="icon" aria-label="Search or jump" className="size-[30px]" onClick={onOpenPalette}>
              <Search aria-hidden="true" />
            </Button>
          </Hint>
          {children}
        </div>
      </div>
    </header>
  );
}
