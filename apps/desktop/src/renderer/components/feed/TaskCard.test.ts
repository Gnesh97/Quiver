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
  expect(html).toContain("Codex Primary · gpt-6.2-sol");
  expect(html).toContain("View changes");
  expect(html).toContain("Summarize in chat");
});
