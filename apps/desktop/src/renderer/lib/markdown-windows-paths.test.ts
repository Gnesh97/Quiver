import { describe, expect, it } from "vitest";
import { decodeMarkdownDestination, isWindowsAbsolutePath } from "./markdown-windows-paths";

describe("isWindowsAbsolutePath", () => {
  it.each([String.raw`C:\Users\Gnesh\.quiver\app.ts`, "d:/work", "E:", String.raw`\\host\share`])(
    "recognizes %s",
    (path) => expect(isWindowsAbsolutePath(path)).toBe(true),
  );

  it.each(["C:relative", String.raw`\root-relative`, "/tmp/file", "https://example.com"])(
    "rejects %s",
    (path) => expect(isWindowsAbsolutePath(path)).toBe(false),
  );
});

describe("decodeMarkdownDestination", () => {
  it("decodes ASCII punctuation escapes and character references in one pass", () => {
    expect(decodeMarkdownDestination(String.raw`\.\_\*\(\)\q\&amp;`)).toBe(String.raw`._*()\q&amp;`);
    expect(decodeMarkdownDestination("&#123;&#x1f680;&amp;&lt;&gt;&quot;&apos;&amp;lt;")).toBe(
      "{🚀&<>\"'&lt;",
    );
  });

  it("preserves unknown references and replaces invalid Unicode scalars", () => {
    expect(decodeMarkdownDestination("&unknown; &#nope; &#0; &#xD800; &#x110000;")).toBe(
      "&unknown; &#nope; � � �",
    );
  });
});
