import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { BaseBranchOptions } from "./ComposerContextStrip";

it("marks the stored base once and offers the other local branches", () => {
  const render = (mainBranch: string, saving = false) => renderToStaticMarkup(createElement(BaseBranchOptions, {
    mainBranch, branches: ["dev", "main", "release/main"], saving, onSelect: () => {}
  }));

  const html = render("dev");
  expect(html).toMatch(/aria-current="true"[^>]*>.*title="dev".*Base branch.*lucide-check/);
  expect(html.match(/title="dev"/g)).toHaveLength(1);
  expect(html).toMatch(/<button[^>]*title="main"/);
  expect(html).toMatch(/<button[^>]*title="release\/main"/);

  const updated = render("main", true);
  expect(updated).toMatch(/aria-current="true"[^>]*>.*title="main".*Base branch.*lucide-check/);
  expect(updated).toMatch(/<button[^>]*title="dev" disabled=""/);
});
