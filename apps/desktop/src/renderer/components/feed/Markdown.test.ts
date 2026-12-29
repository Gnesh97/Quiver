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

  it("preserves Windows paths across streamed paragraphs", () => {
    const first = String.raw`C:\Users\Gnesh\.quiver\app.ts`;
    const second = String.raw`D:\work\_tmp\file.md`;
    const html = render(`${first}\r\n\r\n${second}`).replace(/<p[^>]*>/g, "<p>");
    expect(html).toContain(`<p>${first}</p><p>${second}</p>`);
  });

  it.each([
    String.raw`[log](C:\me\.quiver\log.txt)`,
    String.raw`[log][path]

[path]: C:\me\.quiver\log.txt`,
  ])("displays the Windows link destination as text", (markdown) => {
    const html = render(markdown);
    expect(html).not.toContain("<a ");
    expect(html).toContain(`(${String.raw`C:\me\.quiver\log.txt`})`);
  });

  it("preserves spaces, UNC separators and literal percent sequences in a link path", () => {
    const html = render(String.raw`[log](<\\host\share\R&amp;D folder\literal%5Cname>)`);
    expect(html).toContain(String.raw`(\\host\share\R&amp;D folder\literal%5Cname)`);
  });

  it("keeps ordinary escapes after the path ends or the drive colon is escaped", () => {
    expect(render(String.raw`C:\x and \*this\*; C\:\work\_tmp`)).toContain(
      String.raw`C:\x and *this*; C:\work_tmp`,
    );
  });

  it("keeps explicitly escaped Windows prose backslashes single", () => {
    expect(render(String.raw`C:\\Users\\me\\.quiver`)).toContain(
      String.raw`C:\Users\me\.quiver`,
    );
    expect(render(String.raw`C:\\Users\\me\\.quiver`)).not.toContain(String.raw`\\`);
  });

  it("renders inline entity chips without touching fenced code or bare numbers", () => {
    const html = renderToStaticMarkup(createElement(Markdown, {
      text: "See PR #76 and bare #123 and `#18181c` and release notes.\n\n```ts\n// PR #99\n```\n\nFile apps/desktop/src/App.tsx:12",
      entityContext: { workspaceRoot: String.raw`C:\repo`, vaultRoot: String.raw`C:\Vault`, defaultRepo: "demo/app" },
      entitySummaries: {
        "demo/app:pr:76": {
          key: "demo/app:pr:76",
          kind: "pr",
          label: "PR #76",
          title: "Capsule composer",
          status: "merged",
          url: "https://github.com/demo/app/pull/76",
          meta: "Checks passed"
        }
      },
      onOpenGithub: () => {},
      onOpenFile: () => {}
    }));
    expect(html).toContain("PR #76");
    expect(html).toContain("text-merged");
    expect(html).toContain("App.tsx · L12");
    expect(html).toContain("bare #123");
    expect(html).toContain("#18181c");
    expect(html).toContain("release notes");
    expect(html).toContain("// PR #99");
    expect(html).not.toContain("quiver-entity");
  });
});
