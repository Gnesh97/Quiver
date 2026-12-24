import { describe, expect, it } from "vitest";
import type { ChatMessage, InboxItem } from "@acp/shared";
import { mergeMessages, upsertInboxItem, upsertNewest } from "./upsert";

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

  it("drops duplicate messages and sorts by creation time", () => {
    const first = message("m1", "2026-01-01T00:00:00Z");
    const second = message("m2", "2026-01-02T00:00:00Z");
    expect(mergeMessages({ c: [second] }, "c", [first, second]).c).toEqual([first, second]);
  });
});
