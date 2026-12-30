import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Sidebar } from "./Sidebar";

it("keeps the dock above accounts and moves Skills out of the sidebar", () => {
  const html = renderToStaticMarkup(createElement(Sidebar, {
    open: true, workspaceId: "w", chats: [], tasks: [], view: "chat",
    selectedChatId: null, selectedTaskId: null, canCreate: true,
    onNewChat: vi.fn(), onNewTask: vi.fn(), onWrite: vi.fn(),
    onSelectChat: vi.fn(), onSelectTask: vi.fn(), onOpenSpecs: vi.fn(),
    onOpenSettings: vi.fn(), warningFor: vi.fn(), taskWaitingForModel: vi.fn(),
    igorDock: "Dock", accounts: "Accounts"
  }));

  expect(html).not.toContain("Skills");
  expect(html).toMatch(/Feature specs.*Dock.*Accounts.*Settings/);
});
