import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ChecksTab } from "./ChecksTab";

const props: ComponentProps<typeof ChecksTab> = {
  artifacts: [], loading: false, loadError: null, onRetry: vi.fn(),
  canVerify: false, verifying: false, onVerify: vi.fn(),
  canEnqueueMerge: false, mergeBlocker: null, enqueuing: false, onEnqueueMerge: vi.fn(),
  notices: [], rebase: undefined, mainBranch: "main", updating: false, onUpdateFromMain: vi.fn(),
  pullRequest: {
    prUrl: null, prHeadBranch: null, canPublish: false, publishing: false, busy: false, onPublish: vi.fn(),
    canGetComments: false, gettingComments: false, onGetComments: vi.fn(),
    canGetChecks: false, canFixChecks: false, onGetChecks: vi.fn(), onFixChecks: vi.fn(), needsPullRequest: false
  }
};

it("offers retry instead of an empty result when detail fails", () => {
  const html = renderToStaticMarkup(createElement(ChecksTab, { ...props, loadError: "x" }));
  expect(html).toContain("x");
  expect(html).toContain("Retry");
  expect(html).not.toContain("No checks have run yet");
});

it("shows saved checks when only the diff failed", () => {
  const html = renderToStaticMarkup(createElement(ChecksTab, {
    ...props,
    artifacts: [{
      id: "a", workspaceId: "w", taskId: "t", runId: null, kind: "evidence_bundle",
      title: "Evidence", createdAt: "2027-01-01T00:00:00Z",
      payload: {
        checks: [{ name: "test", command: "test", ok: true, exitCode: 0, outputTail: "", durationMs: 1 }],
        audit: null, riskyFiles: [], diffLineCount: 0
      }
    }]
  }));
  expect(html).toContain("All checks passed");
});

it("says why the actions are locked when only the diff failed", () => {
  const html = renderToStaticMarkup(createElement(ChecksTab, { ...props, diffError: "boom" }));
  expect(html).toContain("boom");
  expect(html).toContain("Retry");
  expect(html).toContain("No checks have run yet");
});
