import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Button } from "./button";
import { HoldToDiscardButton } from "./HoldToDiscardButton";
import { Switch } from "./switch";
import { Tabs, TabsList, TabsTrigger } from "./tabs";

it("gives buttons consistent press feedback and keeps their accessible names", () => {
  const html = renderToStaticMarkup(createElement(Button, null, "Save"));
  expect(html).toContain("q-press");
  expect(html).toContain(">Save</button>");
});

it("keeps the hold indicator decorative and the confirmation interval intact", () => {
  const html = renderToStaticMarkup(createElement(HoldToDiscardButton, {
    holdMs: 800,
    onDiscard: () => {},
  }));
  expect(html).toMatch(/aria-hidden="true"[^>]+q-hold-progress[^>]+--hold-duration:800ms/);
  expect(html).toContain("Hold to discard");
  expect(html).not.toContain("clip-path");
});

it("limits switch and tab motion to the thumb, press feedback, and the tab indicator", () => {
  const switchHtml = renderToStaticMarkup(createElement(Switch, { "aria-label": "Notifications" }));
  expect(switchHtml).toContain('role="switch"');
  expect(switchHtml).toContain("transition-[translate]");
  expect(switchHtml).not.toContain("transition-all");

  const tabsHtml = renderToStaticMarkup(createElement(Tabs, { defaultValue: "history" },
    createElement(TabsList, null, createElement(TabsTrigger, { value: "history" }, "History")),
  ));
  expect(tabsHtml).toContain('role="tab"');
  expect(tabsHtml).toContain("q-press");
  expect(tabsHtml).toContain("after:transition-opacity");
});
