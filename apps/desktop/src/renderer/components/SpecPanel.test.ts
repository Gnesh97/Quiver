import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SpecPanel } from "./SpecPanel";

function render(pinnedModel: boolean) {
  const props = {
    specs: [],
    selectedId: null,
    onSelect: () => {},
    request: "Refactor the parser",
    onRequestChange: () => {},
    modelPicker: createElement("button", { type: "button" }, "Spec model"),
    pinnedModel,
    canCreate: true,
    onCreate: async () => null,
    onApprove: async () => {},
    inputsBySpec: {},
    onInput: () => {}
  };
  return renderToStaticMarkup(createElement(SpecPanel, props));
}

describe("SpecPanel", () => {
  it("displays the current draft and model picker", () => {
    const html = render(false);
    expect(html).toContain(">Refactor the parser</textarea>");
    expect(html).toContain(">Spec model</button>");
  });

  it("explains that the pinned model applies to both spec passes and its tasks", () => {
    expect(render(true)).toContain("drafting, review, and running the tasks");
    expect(render(false)).not.toContain("drafting, review, and running the tasks");
  });
});
