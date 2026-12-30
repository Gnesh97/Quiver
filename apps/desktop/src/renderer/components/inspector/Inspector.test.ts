import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Inspector } from "./Inspector";

it("fits the inspector to the edge with a left border and preserves the overlay controls", () => {
  const html = renderToStaticMarkup(createElement(Inspector, {
    open: true,
    overlay: true,
    width: 380,
    onResize: () => {},
    tab: "diff",
    onTabChange: () => {},
    hasNotices: false,
    panels: { diff: "Diff panel", checks: null, history: null, notes: null },
    drawer: createElement("div", null, "Drawer")
  }));
  expect(html).toContain("border-l border-white/[0.08]");
  expect(html).not.toContain("rounded-[10px]");
  expect(html).not.toMatch(/\bp-1\.5\b/);
  expect(html).toContain("p-2");
  expect(html).toContain("shadow-2xl");
  expect(html).toContain('role="separator"');
  expect(html).toContain('role="tablist"');
  expect(html).not.toContain("clip-path");
  expect(html).toMatch(/<div(?=[^>]*role="tabpanel")(?=[^>]*data-state="inactive")[^>]*\binert=""/);
  expect(html).toContain("Diff panel");
  expect(html).toContain("Drawer");
});
