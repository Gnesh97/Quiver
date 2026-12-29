import { describe, expect, it } from "vitest";
import { githubHeadingSlug, splitMarkdownBlocks, splitMarkdownStreamBlocks } from "./markdown-stream-blocks";

describe("splitMarkdownStreamBlocks", () => {
  it("reuses the finished array until a new block closes", () => {
    const first = splitMarkdownStreamBlocks("First\n\nSec");
    const grown = splitMarkdownStreamBlocks("First\n\nSecond");
    const next = splitMarkdownStreamBlocks("First\n\nSecond\n\nThird");

    expect(first?.finished).toEqual(["First\n\n"]);
    expect(grown?.finished).toBe(first?.finished);
    expect(grown?.tail).toBe("Second");
    expect(next?.finished).toEqual(["First\n\n", "Second\n\n"]);
    expect(next?.finished).not.toBe(grown?.finished);
    expect(next?.tail).toBe("Third");
  });

  it("normalizes CRLF and bare CR before matching a checkpoint", () => {
    const first = splitMarkdownStreamBlocks("Windows first\r\n\r\nTa");
    const next = splitMarkdownStreamBlocks("Windows first\r\n\r\nTail\rtext");

    expect(first?.finished).toEqual(["Windows first\n\n"]);
    expect(next?.finished).toBe(first?.finished);
    expect(next?.finishedLength).toBe("Windows first\n\n".length);
    expect(next?.tail).toBe("Tail\ntext");
  });

  it("keeps blank lines inside a fence in the same block", () => {
    const code = "```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n";
    expect(splitMarkdownBlocks(`Before\n\n${code}After`)).toEqual(["Before\n\n", code, "After"]);
  });

  it("rechecks the boundary when a streamed character completes a list marker", () => {
    expect(splitMarkdownStreamBlocks("- one\n\n2")?.finished).toEqual(["- one\n\n"]);
    expect(splitMarkdownStreamBlocks("- one\n\n2. two")?.finished).toEqual([]);
  });

  it("keeps a recently reused checkpoint when the cache reaches its stream limit", () => {
    const first = splitMarkdownStreamBlocks("LRU first\n\nTail");
    for (let index = 0; index < 7; index++) {
      splitMarkdownStreamBlocks(`LRU stream ${index}\n\nTail`);
    }
    expect(splitMarkdownStreamBlocks("LRU first\n\nTail grows")?.finished).toBe(first?.finished);
    splitMarkdownStreamBlocks("LRU ninth\n\nTail");
    expect(splitMarkdownStreamBlocks("LRU first\n\nTail grows again")?.finished).toBe(first?.finished);
  });

  it.each([
    ["footnotes", "A note[^note]\n\n[^note]: A definition"],
    ["reference definitions", "[log][path]\n\n> [path]: /tmp/log"],
    ["HTML blocks", "<div>\n\nRaw HTML\n\n</div>"],
    ["HTML ids", '# Example\n\nText <span id="example">here</span>'],
    ["setext headings", "Before\n\nMulti-line\nHeading\n---"],
    ["container directives", ":::note\n\nContent\n\n:::"],
    ["display math", "$$\n\nx + y\n\n$$"],
  ])("falls back to a full parse for %s", (_syntax, markdown) => {
    expect(splitMarkdownStreamBlocks(markdown)).toBeNull();
  });

  it("detects duplicate heading slugs across a cached prefix and its tail", () => {
    const first = "# Release Notes!\n\n";
    expect(splitMarkdownStreamBlocks(`${first}# Release`)?.finished).toEqual([first]);
    expect(splitMarkdownStreamBlocks(`${first}# release notes`)).toBeNull();
    expect(githubHeadingSlug("  Release Notes!  ")).toBe("release-notes");
  });
});
