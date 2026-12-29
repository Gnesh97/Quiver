import { useCallback, useEffect, useState } from "react";
import type { InspectorTab } from "@/components/inspector/Inspector";
import type { View } from "@/components/shell/Sidebar";
import { clampPanelWidth, DEFAULT_PANEL_WIDTH, inspectorReducer, isOverlayWindow, type InspectorAction } from "@/lib/view";

const WIDTH_KEY = "acp.changes-width";

/** What is on screen. Nothing here comes from the background service. */
export function useUi() {
  const [view, setView] = useState<View>("chat");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspector, setInspector] = useState({ open: false });
  const [tab, setTab] = useState<InspectorTab>("diff");
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  const [wantedWidth, setWantedWidth] = useState(() => Number(localStorage.getItem(WIDTH_KEY)) || DEFAULT_PANEL_WIDTH);

  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const panelWidth = clampPanelWidth(wantedWidth, windowWidth);
  const resizePanel = useCallback((width: number) => {
    const next = clampPanelWidth(width, window.innerWidth);
    setWantedWidth(next);
    localStorage.setItem(WIDTH_KEY, String(next));
  }, []);
  const dispatchInspector = useCallback((action: InspectorAction) => setInspector((state) => inspectorReducer(state, action)), []);

  return {
    view, setView, sidebarOpen, setSidebarOpen, inspectorOpen: inspector.open, dispatchInspector, tab, setTab,
    terminalOpen, setTerminalOpen, paletteOpen, setPaletteOpen, wizardOpen, setWizardOpen, settingsOpen, setSettingsOpen,
    panelWidth, resizePanel, overlay: isOverlayWindow(windowWidth)
  };
}
