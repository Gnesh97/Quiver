import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { IgorStatusCard } from "./IgorStatusCard";

it("renders the companion ahead of Igor's live status in a full-width card", () => {
  const html = renderToStaticMarkup(createElement(IgorStatusCard, {
    companion: createElement("span", { "data-companion": true }),
    status: "Reviewing",
  }));
  expect(html).toContain('aria-label="Igor status"');
  expect(html).toContain("w-full");
  expect(html).toContain("py-2");
  expect(html).toContain("border-white/[0.08]");
  expect(html).toContain("bg-surface");
  expect(html).toMatch(/data-companion.*>Igor<.*>Reviewing</);
});
