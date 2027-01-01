import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Task } from "@acp/shared";
import { TaskCard } from "./TaskCard";

const noop = () => {};
const render = (patch: Partial<Task>) => renderToStaticMarkup(createElement(TaskCard, {
  task: { id: "task_1", prompt: "Fix parser", status: "failed", runCount: 0, worktreePath: null, ...patch } as Task,
  warning: null, selected: false, busy: false, onOpen: noop, onViewChanges: noop, onSummarize: noop, onDiscard: noop
}));

it("says why a task failed before it ran and offers nothing that needs a run", () => {
  const html = render({ failureCode: "REPO_DIRTY", failureReason: "Commit, stash, or ignore uncommitted changes before starting a task.",
    failureFiles: ["a.ts"], failureFileCount: 1 });
  expect(html).toContain("Commit, stash, or ignore uncommitted changes before starting a task. Affected: a.ts.");
  expect(html).not.toContain("REPO_DIRTY");
  expect(html).not.toContain("View changes");
  expect(html).not.toContain("Summarize in chat");
});

it("shows who ran a task and keeps the actions of one that ran", () => {
  const html = render({ runCount: 1, provider: "codex-cli", accountLabel: "Codex Primary", model: "gpt-6.2-sol" });
  expect(html).toContain("Codex Primary · 6.2 Sol");
  expect(html).toContain("View changes");
  expect(html).toContain("Summarize in chat");
});

it("shows a refused command on one warning line with the full text in its title", () => {
  const html = render({ status: "done", denied: { target: "git push", reason: "Permission refused.", count: 2 } });
  expect(html).toMatch(/<p class="(?=[^"]*\btruncate\b)(?=[^"]*\btext-attention\b)[^"]*" title="Blocked: git push\. Permission refused\. \(\+1 more\)">Blocked: git push\. Permission refused\. \(\+1 more\)<\/p>/);
});

it("shows when a ready task is waiting in the merge queue", () => {
  const html = render({ status: "ready_to_merge", mergeQueuedAt: "2027-01-01T00:00:00Z" });
  expect(html).toContain("In merge queue");
  expect(html).not.toContain("Ready to merge");
});
