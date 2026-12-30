import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ModelCatalog } from "@acp/shared";
import { ComposerModelMenu, ComposerModelMenuBody } from "./ComposerModelMenu";

const catalog: ModelCatalog = [
  {
    accountId: "claude-primary",
    adapter: "claude-code",
    backupAccountIds: [],
    models: [{ model: "claude-haiku-5-5", efforts: ["low", "medium", "high"] }]
  }
];

const model = {
  value: { mode: "pinned" as const, primary: { accountId: "claude-primary", model: "claude-haiku-5-5", reasoningEffort: "low" as const }, fallback: null },
  onChange: () => {}
};
const worker = { value: { mode: "auto" as const }, onChange: () => {} };
const settings = { permissionMode: "full_auto" as const, providers: [], onPermissionModeChange: () => {} };

describe("ComposerModelMenu", () => {
  it("keeps one attention-tinted trigger available when the orchestrator is locked", () => {
    const props = { catalog, model: { ...model, disabled: true }, worker, settings };
    const next = renderToStaticMarkup(createElement(ComposerModelMenu, { ...props, appliesNextTurn: true }));
    expect(next.match(/<button /g)).toHaveLength(1);
    expect(next).toContain("aria-label=\"Models");
    expect(next).toContain("bg-attention/10");
    expect(next).toContain(">claude-haiku-5-5</span>");
    expect(next).toContain(">Applies next turn</span>");
    expect(next).not.toContain("disabled=\"\"");
    const idle = renderToStaticMarkup(createElement(ComposerModelMenu, props));
    expect(idle).not.toContain(">Applies next turn</span>");
  });

  it("opens chat on Orchestrator with two tabs and a fixed reasoning bar", () => {
    const html = renderToStaticMarkup(createElement(ComposerModelMenuBody, { catalog, model, worker, settings, onClose: () => {} }));
    expect(html.match(/role="tab"/g)).toHaveLength(2);
    expect(html.match(/role="tabpanel"[^>]*q-tab-fade/g)).toHaveLength(2);
    expect(html).toContain(">Orchestrator</button>");
    expect(html).toContain(">Worker</button>");
    expect(html).toContain("max-h-[280px] overflow-y-auto");
    expect(html.indexOf("</div>", html.indexOf("max-h-[280px]"))).toBeLessThan(html.indexOf('aria-label="Reasoning"'));
    expect(html).toContain("aria-pressed:bg-foreground");
    expect(html).toContain(">Low</button>");
    expect(html).not.toContain("<select");
  });

  it("offers a filter per model family only when there is more than one", () => {
    const render = (entries: typeof catalog) => renderToStaticMarkup(createElement(ComposerModelMenuBody, { catalog: entries, model, onClose: () => {} }));
    const one = catalog[0]!;
    const mixed = [{ ...one, models: [{ model: "gpt-6-luna", efforts: ["low" as const] }, { model: "claude-haiku-5-5", efforts: ["low" as const] }] }];
    const html = render(mixed);
    expect(html).toContain('aria-label="Model family"');
    for (const name of ["All", "GPT", "Claude"]) expect(html).toContain(`>${name}</button>`);
    expect(html).not.toContain(">Gemini</button>");
    expect(render([{ ...one, models: mixed[0]!.models.slice(0, 1) }])).not.toContain('aria-label="Model family"');
  });

  it("uses instant rows without tabs for notes and quick tasks, with worker settings only for tasks", () => {
    const props = { catalog, model: worker, onClose: () => {} };
    const note = renderToStaticMarkup(createElement(ComposerModelMenuBody, props));
    const task = renderToStaticMarkup(createElement(ComposerModelMenuBody, { ...props, settings }));
    for (const html of [note, task]) {
      expect(html).not.toContain('role="tab"');
      expect(html).toContain("claude-haiku-5-5");
      expect(html).not.toContain("<select");
      expect(html).not.toContain("Apply");
    }
    expect(note).not.toContain("Full auto");
    expect(task).toContain("Full auto");
    expect(task).toContain("Separate work folder");
    expect(task).toContain("0 accounts ready");
  });
});
