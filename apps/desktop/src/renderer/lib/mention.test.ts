import { describe, expect, it } from "vitest";
import { mentionQuery, takeMention, splitMentions, draftPieces } from "./mention";

describe("mentionQuery", () => {
  it("reads the query up to the caret", () => {
    expect(mentionQuery("see @sr", 7)).toEqual({ query: "sr", start: 4 });
    expect(mentionQuery("@", 1)).toEqual({ query: "", start: 0 });
  });

  it.each(["a@b.com", "@a.ts:12-20", "@attachment:x/y"])("ignores %s", (text) => {
    expect(mentionQuery(text, text.length)).toBeNull();
  });
});

describe("takeMention", () => {
  it("preserves surrounding text and places the caret after the path", () => {
    expect(takeMention("see @sr now", 4, 7, "src/a.ts")).toEqual({
      text: "see @src/a.ts now",
      caret: 13,
    });
  });

  it("replaces the whole mention when the caret is inside it", () => {
    expect(takeMention("See @READM.md please", 4, 9, "README.md")).toEqual({
      text: "See @README.md please",
      caret: 14,
    });
  });

  it("preserves the comma immediately after the caret", () => {
    expect(takeMention("See @READM.md, then run tests", 4, 13, "README.md")).toEqual({
      text: "See @README.md, then run tests",
      caret: 14,
    });
  });

  it("replaces internal commas and dots while preserving the sentence period", () => {
    expect(takeMention("See @report,draf.v1.md.", 4, 11, "report,draft.v1.md")).toEqual({
      text: "See @report,draft.v1.md.",
      caret: 23,
    });
  });

  it("quotes paths containing spaces", () => {
    expect(takeMention("@", 0, 1, "my dir/a.ts")).toEqual({
      text: '@"my dir/a.ts"',
      caret: 14,
    });
  });

  it("does not repeat a closing bracket the path already has", () => {
    expect(takeMention("@fixtures/[slug]", 0, 15, "fixtures/[slug]").text).toBe("@fixtures/[slug]");
  });
});

it("marks @ file mentions and nothing else", () => {
  expect(splitMentions('Read @README.md, then @"my notes.md" and mail a@b.com @attachment:0123456789/x.png')
    .filter((part) => part.mention).map((part) => part.value)).toEqual(["@README.md", '@"my notes.md"']);
});

it("tells quoted lines from typed ones", () => {
  expect(draftPieces("> said\nsee @a.ts").map(({ kind }) => kind)).toEqual(["quote-mark", "quote", "text", "text", "mention"]);
});
