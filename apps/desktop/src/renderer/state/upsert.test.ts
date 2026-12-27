import { describe, expect, it } from "vitest";
import { ChatSessionSchema, initialSelectionState, type ChatMessage, type InboxItem } from "@acp/shared";
import { mergeMessages, upsertChatSession, upsertInboxItem, upsertNewest } from "./upsert";

const inbox = (status: InboxItem["status"]) => ({ id: "i1", status }) as InboxItem;
const message = (id: string, createdAt: string) => ({ id, createdAt }) as ChatMessage;

describe("upsert", () => {
  it("keeps a resolved inbox item when a late pending copy arrives", () => {
    expect(upsertInboxItem([inbox("approved")], inbox("pending"))).toEqual([inbox("approved")]);
  });

  it("does not let an older copy overwrite a newer one", () => {
    const newer = { id: "a", updatedAt: "2026-01-02T00:00:00Z" };
    expect(upsertNewest([newer], { id: "a", updatedAt: "2026-01-01T00:00:00Z" })).toEqual([newer]);
  });

  it("keeps the next-turn model choice when an older chat response has the same timestamp", () => {
    const old = ChatSessionSchema.parse({
      id: "a", workspaceId: "workspace", title: "Chat", status: "running",
      leadState: initialSelectionState(),
      createdAt: "2026-01-02T00:00:00Z", updatedAt: "2026-01-02T00:00:01Z"
    });
    const current = {
      ...old,
      leadState: {
        ...initialSelectionState(), revision: 1,
        nextSelection: { mode: "pinned", primary: { accountId: "primary", model: "gpt-5.5", reasoningEffort: "low" }, fallback: null }
      }
    } as const;

    expect(upsertChatSession([current], old)).toEqual([current]);
  });

  it("drops duplicate messages and sorts by creation time", () => {
    const first = message("m1", "2026-01-01T00:00:00Z");
    const second = message("m2", "2026-01-02T00:00:00Z");
    expect(mergeMessages({ c: [second] }, "c", [first, second]).c).toEqual([first, second]);
  });
});
