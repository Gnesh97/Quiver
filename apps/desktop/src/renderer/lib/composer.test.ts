import { describe, expect, it } from "vitest";
import type { TaskStatus } from "@acp/shared";
import { joinDraft, splitDraft } from "./attachments";
import { modelDraftKey, boxSwapped, clearSent, composerMode, draftKey, moveChoice, moveDraft, restoreFailed, queuedNoteProblem, withRemoved } from "./composer";

describe("queued notes", () => {
  it("allows plain text before the task starts", () => {
    expect(queuedNoteProblem("queued", 0, false)).toBeNull();
  });

  it("explains why a draft with either option must wait", () => {
    expect(queuedNoteProblem("queued", 1, false)).toMatch(/wait.*starts/i);
    expect(queuedNoteProblem("queued", 0, true)).toMatch(/wait.*starts/i);
  });

  it("allows both options once the task starts", () => {
    expect(queuedNoteProblem("running", 1, true)).toBeNull();
  });
});

describe("composerMode", () => {
  it("waits while the chat is replying", () => expect(composerMode({ view: "chat", chatStatus: "running" })).toBe("chatBusy"));
  it("takes a message otherwise", () => expect(composerMode({ view: "chat", chatStatus: "idle" })).toBe("chat"));
  it("guides the task that is working", () => expect(composerMode({ view: "task", taskStatus: "running" })).toBe("guide"));
  it("guides a queued task before it starts", () => expect(composerMode({ view: "task", taskStatus: "queued" })).toBe("guide"));
  it("starts a new task in every other state", () => {
    for (const taskStatus of ["needs_approval", "verifying", "done", "failed", "ready_to_merge", undefined] as (TaskStatus | undefined)[]) {
      expect(composerMode({ view: "task", taskStatus })).toBe("newTask");
    }
  });
});

describe("drafts", () => {
  const where = { chatId: "x", taskId: "x", workspaceId: "x" };

  it("keys chat, new task and guide text apart even when the ids match", () => {
    expect(draftKey({ mode: "chat", ...where })).toBe("chat:x");
    expect(draftKey({ mode: "chatBusy", ...where })).toBe("chat:x");
    expect(draftKey({ mode: "newTask", ...where })).toBe("task:x");
    expect(draftKey({ mode: "guide", ...where })).toBe("guide:x");
  });

  it("keeps the text of a chat that does not exist yet per project", () => {
    expect(draftKey({ mode: "chat", workspaceId: "w" })).toBe("chat:new:w");
  });

  it("clears the box after a send, but not text typed while it was on its way", () => {
    expect(clearSent({ "guide:t": " go " }, "guide:t", "go")).toEqual({ "guide:t": "" });
    const drafts = { "guide:t": "go on" };
    expect(clearSent(drafts, "guide:t", "go")).toBe(drafts);
  });

  it("gives a failed send back without dropping newer text", () => {
    expect(restoreFailed({ "chat:c": "" }, "chat:c", "first")).toEqual({ "chat:c": "first" });
    expect(restoreFailed({ "chat:c": "second" }, "chat:c", "first")).toEqual({ "chat:c": "first\n\nsecond" });
  });

  it("moves text to another box, after what is already there", () => {
    expect(moveDraft({ "guide:t": "note" }, "guide:t", "task:w")).toEqual({ "guide:t": "", "task:w": "note" });
    expect(moveDraft({ "guide:t": "note", "task:w": "plan" }, "guide:t", "task:w")).toEqual({ "guide:t": "", "task:w": "plan\n\nnote" });
    const drafts = { "task:w": "plan" };
    expect(moveDraft(drafts, "guide:t", "task:w")).toBe(drafts);
  });
});

describe("boxSwapped", () => {
  const writing = { taskId: "t", mode: "guide" as const, value: "note" };

  it("notices a task finishing or starting while the user writes", () => {
    expect(boxSwapped(writing, { taskId: "t", mode: "newTask", value: "" })).toBe(true);
    expect(boxSwapped({ taskId: "t", mode: "newTask", value: "next" }, { taskId: "t", mode: "guide", value: "" })).toBe(true);
  });

  it("notices a new task taking over the box the user is still typing in", () => {
    expect(boxSwapped({ taskId: null, mode: "newTask", value: "next" }, { taskId: "new", mode: "guide", value: "" })).toBe(true);
  });

  it("leaves the cursor alone when the user chose the change or had typed nothing", () => {
    expect(boxSwapped(writing, { taskId: null, mode: "newTask", value: "" })).toBe(false);
    expect(boxSwapped(writing, { taskId: "t", mode: "chat", value: "" })).toBe(false);
    expect(boxSwapped({ ...writing, value: " " }, { taskId: "t", mode: "newTask", value: "" })).toBe(false);
    expect(boxSwapped(writing, writing)).toBe(false);
  });
});

it("does not send a second message while waiting for a model", () => {
  expect(composerMode({ view: "chat", chatStatus: "awaiting_model" })).toBe("chatBusy");
});

it("isolates chat, task, note and spec drafts", () => {
  const keys = ["a", "b"].flatMap(workspace => ["x", "y"].flatMap(id =>
    (["lead", "worker", "task", "note", "spec", "rewind"] as const).map(kind => modelDraftKey(workspace, kind, id))));
  expect(new Set(keys).size).toBe(24);
});

it("keeps the attached files of both drafts at the end when one moves into another", () => {
  const drafts = { "guide:t": joinDraft("note", ["@b.png"]), "task:w": joinDraft("plan", ["@a.png"]) };
  expect(splitDraft(moveDraft(drafts, "guide:t", "task:w")["task:w"]!)).toEqual({ text: "plan\n\nnote", refs: ["@a.png", "@b.png"] });
});

it("moves a new chat's choice to that chat only", () => {
  const choices: Record<string, string> = { ws: "full_auto", other: "ask" };
  expect(moveChoice(choices, "ws", "chat")).toEqual({ chat: "full_auto", other: "ask" });
  expect(moveChoice(choices, "none", "chat")).toBe(choices);
});

describe("withRemoved", () => {
  it("puts a removed message in front of the draft and leaves it alone when the message had gone", () => {
    const drafts = { "chat:x": "new words" };
    expect(withRemoved(drafts, "chat:x", { content: "waiting" })).toEqual({ "chat:x": "waiting\n\nnew words" });
    expect(withRemoved(drafts, "chat:x", null)).toBe(drafts);
  });
});
