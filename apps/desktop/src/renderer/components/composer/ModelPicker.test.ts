import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ModelCatalog } from "@acp/shared";
import { ModelPicker } from "./ModelPicker";

const catalog: ModelCatalog = [
  {
    accountId: "claude-primary",
    adapter: "claude-code",
    backupAccountIds: [],
    models: [{ model: "claude-haiku-5-5", efforts: ["low", "medium", "high"] }]
  }
];

describe("ModelPicker compact", () => {
  it("shows Applies next turn when queued and hides it otherwise", () => {
    const base = {
      label: "Chat model",
      value: { mode: "pinned" as const, primary: { accountId: "claude-primary", model: "claude-haiku-5-5", reasoningEffort: "low" as const }, fallback: null },
      catalog,
      compact: true,
      onChange: () => {}
    };
    const next = renderToStaticMarkup(createElement(ModelPicker, { ...base, appliesNextTurn: true }));
    expect(next).toContain(">Applies next turn</span>");

    const idle = renderToStaticMarkup(createElement(ModelPicker, { ...base, appliesNextTurn: false }));
    expect(idle).not.toContain(">Applies next turn</span>");
  });
});
