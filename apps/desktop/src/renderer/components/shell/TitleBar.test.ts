import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { TitleBar } from "./TitleBar";

afterEach(() => vi.unstubAllGlobals());

it("places the icon-only search button immediately before Changes", () => {
  vi.stubGlobal("window", { acpBridge: { platform: "win32" } });
  const html = renderToStaticMarkup(createElement(TitleBar, {
    sidebarOpen: true, onToggleSidebar: vi.fn(), onOpenPalette: vi.fn()
  }, createElement("button", null, "Changes")));

  const search = html.match(/<button [^>]*aria-label="Search or jump"[^>]*>/)?.[0];
  expect(search).toContain("size-[30px]");
  expect(search).toContain('data-variant="ghost"');
  expect(html).toMatch(/aria-label="Search or jump"[^>]*><svg[^>]*lucide-search.*?<\/svg><\/button><button>Changes/);
  expect(html).not.toContain("Search or jump...");
});
