import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Artifact, SpecPayload } from "@acp/shared";
import { describe, expect, it } from "vitest";
import { SpecPanel } from "./SpecPanel";

function render(pinnedModel: boolean, overrides: Partial<Parameters<typeof SpecPanel>[0]> = {}) {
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
    onInput: () => {},
    ...overrides
  };
  return renderToStaticMarkup(createElement(SpecPanel, props));
}

function spec(id: string, status: SpecPayload["status"]): Artifact {
  return {
    id, title: id, workspaceId: "workspace", taskId: null, runId: null, kind: "spec",
    createdAt: "2026-12-27T00:00:00.000Z",
    payload: {
      status, request: id, chatSessionId: null, draft: null, review: null, plan: null,
      resolutions: {}, taskIds: {}, architectMembershipId: null, skepticMembershipId: null,
      sameMembershipFallback: false, error: null
    } satisfies SpecPayload
  };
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

  it("opens the selected paused spec while another spec waits for approval", () => {
    const html = render(false, {
      specs: [spec("Paused", "awaiting_model"), spec("Review", "awaiting_approval")],
      selectedId: "Paused",
      notice: "Choose a model to continue."
    });
    expect(html).toContain('<option value="Paused" selected="">Paused</option>');
    expect(html).toContain("Waiting for a model");
    expect(html).toContain("Choose a model to continue.");
    expect(html).not.toContain("Approve and start");
  });
});
