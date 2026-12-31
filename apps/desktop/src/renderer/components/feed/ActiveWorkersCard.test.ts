import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Task, TaskDiffSummary } from "@acp/shared";
import { selectActiveWorkers } from "../../lib/active-workers";
import { ActiveWorkersCard, ActiveWorkersCardBody, type ActiveWorkersCardProps } from "./ActiveWorkersCard";

const empty = selectActiveWorkers([], "project");
const companion = createElement("span", { "data-companion": true });
const onOpenTask = () => {};
const task = (id: string, status: Task["status"], provider: string, prompt = id) =>
  ({ id, status, selectedProvider: provider, prompt, workspaceId: "project" }) as unknown as Task;
const working = task("running", "running", "Codex", "Update worker.ts\r\nInternal instructions");
const waiting = task("waiting", "needs_approval", "Claude");
const failed = task("failed", "failed", "Antigravity");
const done = task("done", "done", "Gemini");
const queued = task("queued", "queued", "");
const summarize = (...tasks: Task[]) => selectActiveWorkers(tasks, "project", {
  sessionTaskIds: new Set(tasks.map(({ id }) => id)),
});

function renderCard(props: Partial<ActiveWorkersCardProps> = {}) {
  return renderToStaticMarkup(createElement(ActiveWorkersCard, { summary: empty, onOpenTask, ...props }));
}

it("hides an empty card unless a companion is present", () => {
  expect(renderCard()).toBe("");
  expect(renderCard({ companion: false })).toBe("");
  expect(renderCard({ companion })).toContain("Igor · Idle");
  const html = renderCard({ companion, companionStatus: "Reviewing", className: "in-chat-header" });
  expect(html).toContain("Igor · Reviewing");
  expect(html).toContain("relative min-w-0 in-chat-header");
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("q-chevron");
  expect(html).toMatch(/<\/button>.*<span hidden=""><span data-companion="true"/);
});

it("shows the headline and prioritizes failures over waiting in the trigger", () => {
  expect(renderCard({ summary: summarize(working, done) })).toContain("1 working · 1 done");
  expect(renderCard({ summary: summarize(working) })).toContain("bg-ready");
  expect(renderCard({ summary: summarize(working, waiting) })).toContain("bg-attention");
  expect(renderCard({ summary: summarize(working, waiting, failed) })).toContain("bg-failed");
});

it("renders the companion and a single status glyph per worker with the first prompt line and diff", () => {
  const html = renderToStaticMarkup(createElement(ActiveWorkersCardBody, {
    summary: summarize(working, waiting, failed, done, queued),
    companion,
    companionStatus: "Working",
    diffSummaries: { running: { available: true, totalAdded: 18, totalRemoved: 4 } as TaskDiffSummary },
    onOpenTask,
  }));
  expect(html).toMatch(/data-companion.*>Igor<.*<p class="[^"]*truncate[^"]*">Lead orchestrator<\/p>.*>Working</);
  expect(html).toContain("q-blur-swap");
  const rows = html.match(/<button\b.*?<\/button>/g) ?? [];
  expect(rows).toHaveLength(5);
  expect(rows[0]).toMatch(/>CL<.*>waiting<.*Needs approval.*bg-attention/);
  expect(rows[1]).toMatch(/>CX<.*>Update worker\.ts<.*>\+18<.*>-4<.*q-spin-fast/);
  expect(rows[2]).toMatch(/>AI<.*>queued<.*Queued.*bg-muted-foreground/);
  expect(rows[3]).toMatch(/>AG<.*>failed<.*Failed.*bg-failed/);
  expect(rows[4]).toMatch(/>GE<.*>done<.*Done.*text-ready/);
  expect(rows.join("")).not.toContain("Internal instructions");
  for (const row of rows) expect(row.match(/aria-hidden="true"/g)).toHaveLength(1);
});

it("omits the workers divider for an idle companion and omits the lead section without Igor", () => {
  const idle = renderToStaticMarkup(createElement(ActiveWorkersCardBody, { summary: empty, companion, onOpenTask }));
  expect(idle).toContain(">Idle<");
  expect(idle).not.toContain("border-t");

  const workers = renderToStaticMarkup(createElement(ActiveWorkersCardBody, { summary: summarize(working), onOpenTask }));
  expect(workers).not.toContain("Lead orchestrator");
  expect(workers).not.toContain("border-t");
});

it("visibly labels the worker receiving a note", () => {
  const html = renderToStaticMarkup(createElement(ActiveWorkersCardBody, {
    summary: selectActiveWorkers([working, queued], "project", { steeringTaskId: queued.id }),
    onOpenTask,
  }));
  const rows = html.match(/<button\b.*?<\/button>/g) ?? [];
  expect(rows[0]).not.toContain("Steering...");
  expect(rows[1]).toMatch(/>queued<.*>Steering\.\.\.<\/span>/);
  expect(rows[1]).not.toContain('class="sr-only">Steering...');
});

it("takes the badge from the provider that really ran and says why a worker failed", () => {
  const resolved = { ...task("auto", "failed", ""), provider: "codex-cli", accountLabel: "Codex Primary",
    failureReason: "The worker finished without changing any files." };
  const summary = summarize(resolved);
  expect(summary.items[0]).toMatchObject({ providerShort: "CX", providerLabel: "Codex Primary" });
  const html = renderToStaticMarkup(createElement(ActiveWorkersCardBody, { summary, onOpenTask }));
  expect(html).toContain("The worker finished without changing any files.");
});
