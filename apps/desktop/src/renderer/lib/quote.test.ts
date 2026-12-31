import { joinDraft, splitDraft } from "./attachments";
import { describe, expect, it } from "vitest";
import { quoteAnchorTop, quoteWithin, quoteInto } from "./quote";

describe("quoteInto", () => {
  it("quotes each line and leaves room for a reply", () => {
    expect(quoteInto("", "a\nb")).toBe("> a\n> b\n\n");
    expect(quoteInto("why?", "a")).toBe("why?\n\n> a\n\n");
  });

  it("preserves the draft for empty or whitespace-only selections", () => {
    expect(quoteInto("why?\n", "")).toBe("why?\n");
    expect(quoteInto("why?\n", " \t\r\n")).toBe("why?\n");
  });

  it("normalizes CRLF and keeps a single blank line between quotes", () => {
    const first = quoteInto("why?\n", "a\r\nb");
    expect(quoteInto(first, "c")).toBe("why?\n\n> a\n> b\n\n> c\n\n");
    expect(quoteInto("why?\n\n\n", "a")).toBe("why?\n\n> a\n\n");
  });
});

it("refuses a quote the chat box could not send", () => {
  expect(quoteWithin("", "a", 8000)).toBe("> a\n\n");
  expect(quoteWithin("why?", "a".repeat(8000), 8000)).toBeNull();
});

it("keeps the quote button inside the visible feed", () => {
  const feed = { top: 100, bottom: 500 };
  expect(quoteAnchorTop({ top: 300, bottom: 320 }, feed)).toBe(300);
  expect(quoteAnchorTop({ top: -200, bottom: 320 }, feed)).toBe(132);
  expect(quoteAnchorTop({ top: -200, bottom: 50 }, feed)).toBeNull();
  expect(quoteAnchorTop({ top: 600, bottom: 620 }, feed)).toBeNull();
});

it("quotes into the typed text, not after the attached files", () => {
  const next = quoteWithin(joinDraft("hi", ["@a.png"]), "said", 100)!;
  expect(splitDraft(next)).toEqual({ text: "hi\n\n> said\n\n", refs: ["@a.png"] });
});
