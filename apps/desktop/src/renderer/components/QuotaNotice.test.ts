import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { QuotaNotice } from "./QuotaNotice";

describe("QuotaNotice", () => {
  it("requires an explicit choice before Continue can be used", () => {
    const html = renderToStaticMarkup(createElement(QuotaNotice, {
      notice: { kind: "pause", id: "pause-1" }, catalog: [], onContinue: async () => true
    }));
    expect(html).toContain('aria-label="Choose model"');
    expect(html).toMatch(/<button[^>]+disabled=""[^>]*>Continue<\/button>/);
    expect(html).not.toContain(">Dismiss<");
  });

  it("offers a non-blocking warning with just switching and dismissal", () => {
    const html = renderToStaticMarkup(createElement(QuotaNotice, {
      notice: { kind: "warning", id: "window-1" }, catalog: [], onSwitch: async () => true, onDismiss: async () => true
    }));
    expect(html).toContain('aria-label="Switch model"');
    expect(html).toContain(">Dismiss<");
    expect(html).not.toContain(">Continue<");
    expect(html).not.toContain("autofocus");
  });
});
