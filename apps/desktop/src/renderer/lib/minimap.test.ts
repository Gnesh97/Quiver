import type { ChatMessage } from "@acp/shared";
import { expect, it } from "vitest";
import { minimapItems } from "./minimap";

function message(id: string, role: ChatMessage["role"], content: string, linkedTaskIds: string[] = []): ChatMessage {
  return { id, role, content, linkedTaskIds, chatSessionId: "chat", membershipId: null, createdAt: "2026-06-15T12:00:00Z" };
}

it("keeps user messages and task starts in conversation order", () => {
  const items = minimapItems([
    message("1", "system", "Ready", ["task"]),
    message("2", "user", "Review\r\nDetails"),
    message("3", "assistant", "Checking"),
    message("4", "assistant", "Working", ["a", "b"]),
    message("5", "user", "x".repeat(141)),
    message("6", "assistant", "Done"),
    message("7", "user", "Next", ["c"]),
    message("8", "system", "Updated"),
    message("9", "assistant", "Working", ["c"]),
    message("10", "user", "y".repeat(140)),
    message("11", "user", "\u2063@notes.md")
  ]);

  expect(items).toEqual([
    { id: "2", label: "Review Details", task: false },
    { id: "4", label: "Working", task: true },
    { id: "5", label: "x".repeat(139) + "…", task: false },
    { id: "7", label: "Next", task: false },
    { id: "9", label: "Working", task: true },
    { id: "10", label: "y".repeat(140), task: false },
    { id: "11", label: "Attachment", task: false }
  ]);
});
