import { createElement, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ChatMessageSchema, type Task } from "@acp/shared";
import type { ActiveWorkersSummary } from "@/lib/active-workers";
import { ChatView } from "./ChatView";
import { TaskCard } from "./TaskCard";

vi.mock("./ActiveWorkersCard", () => ({
  ActiveWorkersCard: ({ companion, companionStatus }: { companion?: ReactNode; companionStatus?: string }) =>
    createElement("div", { "data-workers": "", "data-status": companionStatus }, companion)
}));

const noop = () => {};
const activeWorkers: ActiveWorkersSummary = {
  items: [],
  counts: { waiting: 0, working: 0, queued: 0, failed: 0, done: 0 },
  headline: ""
};
const message = ChatMessageSchema.parse({
  id: "message",
  chatSessionId: "chat",
  role: "user",
  content: "Hello",
  createdAt: "2026-01-01T00:00:00Z"
});

function renderChat(props: Partial<ComponentProps<typeof ChatView>> = {}) {
  return renderToStaticMarkup(createElement(ChatView, {
    messages: [],
    loading: false,
    tasks: [],
    streamingText: "",
    selectedTaskId: null,
    running: false,
    activeWorkers,
    empty: false,
    header: createElement("h1", null, "Example chat"),
    companion: createElement("span", { "data-companion": "" }),
    companionStatus: "Working",
    onSelectTask: noop,
    onViewChanges: noop,
    onSummarizeTask: noop,
    onDiscardTask: noop,
    warningFor: () => null,
    requests: [],
    ...props
  }));
}

describe("ChatView", () => {
  it("shows an attachment filename as a noninteractive chip in a user message", () => {
    const html = renderChat({ messages: [{ ...message, content: "See @attachment:0123456789/a.png now" }] });
    expect(html).toMatch(/<span[^>]*title="a\.png"[^>]*>[\s\S]*?>a\.png<\/span>.*? now/);
    expect(html).not.toContain("@attachment:");
  });

  it("shows an attachment filename when a reply quotes its reference", () => {
    const html = renderChat({ messages: [{ ...message, role: "assistant", content: "See `@attachment:0123456789/a.png`." }] });
    expect(html).toContain(">a.png</span>");
    expect(html).not.toContain("@attachment:");
  });

  it("shows conversation navigation from six user messages", () => {
    const messages = Array.from({ length: 6 }, (_, index) => ({ ...message, id: String(index) }));
    expect(renderChat({ messages: messages.slice(1) })).not.toContain("Conversation minimap");
    expect(renderChat({ messages })).toContain('aria-label="Conversation minimap"');
  });

  it("offers one Copy reply button per completed assistant message only", () => {
    const html = renderChat({
      messages: [
        message,
        { ...message, id: "first", role: "assistant", content: "**Answer**" },
        { ...message, id: "system", role: "system" },
        { ...message, id: "second", role: "assistant", content: "`code`" }
      ],
      streamingText: "Still writing"
    });
    expect(html.match(/Copy reply/g)).toHaveLength(2);
    expect(html).toMatch(/>Hello<[\s\S]*>Answer<[\s\S]*Copy reply[\s\S]*>code<[\s\S]*Copy reply[\s\S]*Still writing/);
  });

  it("offers branching only on the completed reply while another reply streams", () => {
    const html = renderChat({
      messages: [
        message,
        { ...message, id: "answer", role: "assistant", content: "Answer" },
        { ...message, id: "system", role: "system", content: "System notice" }
      ],
      running: true,
      streamingText: "Still writing",
      onBranch: noop
    });
    expect(html.match(/Branch from here/g)).toHaveLength(1);
    expect(html).toMatch(/>Answer<[\s\S]*Copy reply[\s\S]*Branch from here[\s\S]*Still writing/);
  });

  it.each([
    { branch: "loading", props: { loading: true }, body: 'aria-label="Loading the conversation"' },
    { branch: "empty", props: { empty: true }, body: "Start the conversation" },
    { branch: "messages", props: { messages: [message] }, body: 'role="log"' }
  ])("keeps the header first and the workers ahead of the $branch body", ({ props, body }) => {
    const html = renderChat(props);
    const header = html.match(/^<div[^>]*>(<header[^>]*>[\s\S]*?<\/header>)/)?.[1] ?? "";
    expect(header).toContain("h-12 shrink-0");
    expect(header).toContain("bg-canvas");
    expect(header).toContain("border-b border-white/[0.08]");
    expect(header).not.toContain("overflow-hidden");
    expect(header).toContain('<h1>Example chat</h1>');
    expect(header).toContain('data-workers=""');
    expect(html.indexOf(body)).toBeGreaterThan(html.indexOf("</header>"));
    expect(html.slice(html.indexOf("</header>"))).toContain("mx-auto w-full max-w-[760px]");
  });

  it("docks the companion alongside workers even when the summary has no items", () => {
    const html = renderChat({ messages: [message] });
    expect(html).toContain('<div data-workers="" data-status="Working"><span data-companion=""');
  });

  it("places the companion in the empty state once", () => {
    const html = renderChat({ empty: true });
    expect(html.match(/data-companion=/g)).toHaveLength(1);
    expect(html.indexOf("data-companion=")).toBeGreaterThan(html.indexOf("</header>"));
  });

  it("puts messages, streaming text and requests inside the scroll area's reading column", () => {
    const html = renderChat({
      messages: [message],
      running: true,
      streamingText: "Streaming `src`",
      requests: [{ key: "request", at: "9999", node: createElement("p", null, "Request") }]
    });
    expect(html).toMatch(/role="log"[^>]*class="[^"]*overflow-y-auto[^"]*"><div class="[^"]*mx-auto w-full max-w-\[760px\][^"]*gap-6[^"]*px-4/);
    expect(html).toMatch(/>Hello<[\s\S]*aria-busy="true"[\s\S]*>Request<\/p><\/div><\/div><\/div>/);
    expect(html).toMatch(/<code class="[^"]*px-1\.5 py-0\.5[^"]*">src<\/code>/);
  });

  it("keeps a card under the reply of the turn that asked for it", () => {
    const at = (id: string, role: "user" | "assistant" | "system", second: number, content: string) =>
      ({ ...message, id, role, content, createdAt: `2026-01-01T00:00:0${second}.000Z` });
    const card = (key: string, second: number) =>
      ({ key, at: `2026-01-01T00:00:0${second}.000Z`, node: createElement("p", null, key) });
    const html = renderChat({
      messages: [at("1", "user", 1, "ask"), at("2", "assistant", 3, "reply"), at("3", "user", 4, "again"),
        at("4", "user", 6, "more"), at("5", "assistant", 7, "later"),
        at("6", "system", 9, "switched"), at("7", "assistant", 9, "after switch")],
      requests: [card("replied", 2), card("unanswered", 5), card("handed over", 8), { ...card("waiting", 9), at: "2026-01-01T00:00:09.500Z" }]
    });
    const order = [">reply<", ">replied<", ">again<", ">unanswered<", ">more<", ">later<", ">after switch<", ">handed over<", ">waiting<"].map((text) => html.indexOf(text));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);

    const stopped = renderChat({
      messages: [at("1", "system", 2, "Lead turn stopped."), at("2", "assistant", 3, "summary")],
      requests: [card("stopped card", 1)]
    });
    expect(stopped.indexOf(">stopped card<")).toBeLessThan(stopped.indexOf(">summary<"));
  });
});

describe("TaskCard", () => {
  it("keeps the task actions and gives the changes preview one bordered surface", () => {
    const task = {
      prompt: "Update the project",
      status: "ready_to_merge",
      worktreePath: "/work",
      mergeQueuedAt: null
    } as Task;
    const html = renderToStaticMarkup(createElement(TaskCard, {
      task,
      warning: null,
      selected: false,
      busy: false,
      diffSummary: {
        available: true,
        files: [{ path: "README.md", added: 2, removed: 1 }],
        fileCount: 1,
        totalAdded: 2,
        totalRemoved: 1
      },
      onOpen: noop,
      onViewChanges: noop,
      onSummarize: noop,
      onDiscard: noop
    }));
    expect(html.match(/^<div[^>]*>/)?.[0]).not.toMatch(/\bborder\b|\bbg-card\b/);
    expect(html).toMatch(/<button[^>]*class="[^"]*\bborder border-white\/\[0\.08\][^"]*">[\s\S]*Changes/);
    expect(html).toContain(">View changes<");
    expect(html).toContain(">Summarize in chat<");
    expect(html).toContain(">Delete task changes<");
  });
});
