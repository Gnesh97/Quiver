import type { DryRunPreview } from "@acp/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PlanDrawer } from "./PlanDrawer";

const preview: DryRunPreview = {
  workspaceId: "project-1",
  profile: "quick_fix",
  selectedMembershipId: "primary",
  adapter: "codex-cli",
  fallbackOrder: ["backup"],
  branchName: "acp/<task-id>",
  dirtyRepo: false,
  capabilities: null,
  warnings: [],
  routing: {
    tier: "balanced",
    effort: "medium",
    model: "gpt-6.2-sol",
    score: 5,
    signals: { oracleStrength: 1, impactRadius: 1, dependencyDepth: 1, ambiguity: 1, contextSize: 1, reasons: [] },
    rationale: ["Selected gpt-6.2-sol at medium effort."],
    overridden: true
  },
  contextSummary: null
};

describe("PlanDrawer", () => {
  it("explains the model using the plan's routing response", () => {
    const html = renderToStaticMarkup(createElement(PlanDrawer, {
      input: { workspaceId: "project-1", profile: "quick_fix", prompt: "Add a note" },
      preview,
      providers: [],
      starting: false,
      onRun: () => {},
      onCancel: () => {}
    }));
    expect(html.match(/<details class="q-disclosure /g)).toHaveLength(2);
    expect(html).not.toContain("animate-in");
    expect(html).toContain("6.2 Sol, balanced level, medium effort");
    const rationale = html.match(/<details[^>]*><summary[^>]*>Why this model\?<\/summary>(.*?)<\/details>/)?.[1] ?? "";
    expect(rationale).toContain("Selected gpt-6.2-sol at medium effort.");
  });
});
