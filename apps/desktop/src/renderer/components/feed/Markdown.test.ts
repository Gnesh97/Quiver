import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";

const render = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

describe("Markdown", () => {
  it("gives a fenced block its language and a Copy button", () => {
    const html = render("```ts\nconst a = 1;\n```");
    expect(html).toContain(">ts<");
    expect(html).toContain(">Copy<");
    expect(html).toContain("const a = 1;");
  });

  it("keeps raw HTML as text", () => {
    const html = render("<script>alert(1)</script>\n\nhello <b>there</b>");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("writes a link as text with its address, never as something to follow", () => {
    const html = render("[the docs](https://example.com/a) and https://example.com/b");
    expect(html).not.toContain("<a ");
    expect(html).toContain("the docs");
    expect(html).toContain("https://example.com/a");
    expect(html.split("https://example.com/b")).toHaveLength(2);
  });

  it("shows only the alt text of an image", () => {
    const html = render("![a chart](https://example.com/x.png)");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("example.com");
    expect(html).toContain("a chart");
  });
});
