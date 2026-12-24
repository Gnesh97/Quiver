import { describe, expect, it } from "vitest";
import type { TaskStatus } from "@acp/shared";
import { composerMode } from "./composer";

describe("composerMode", () => {
  it("waits while the chat is replying", () => expect(composerMode({ view: "chat", chatStatus: "running" })).toBe("chatBusy"));
  it("takes a message otherwise", () => expect(composerMode({ view: "chat", chatStatus: "idle" })).toBe("chat"));
  it("guides the task that is working", () => expect(composerMode({ view: "task", taskStatus: "running" })).toBe("guide"));
  it("starts a new task in every other state", () => {
    for (const taskStatus of ["queued", "done", "failed", "ready_to_merge", undefined] as (TaskStatus | undefined)[]) {
      expect(composerMode({ view: "task", taskStatus })).toBe("newTask");
    }
  });
});
