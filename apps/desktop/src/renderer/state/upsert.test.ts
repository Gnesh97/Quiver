import { describe, expect, it } from "vitest";
import { ChatSessionSchema, initialSelectionState, type ChatMessage, type InboxItem, type QuotaNoticeView } from "@acp/shared";
import { liveTasks, mergeMessages, mergeQuotaNotices, withoutKey, upsertChatSession, upsertInboxItem, upsertNewest, upsertQuotaNotice, withoutId } from "./upsert";

const inbox = (status: InboxItem["status"]) => ({ id: "i1", status }) as InboxItem;
const message = (id: string, createdAt: string) => ({ id, createdAt }) as ChatMessage;
const notice: QuotaNoticeView = { id: "notice-1", accountId: "primary", window: "weekly", status: "warning",
  endsAt: "2026-01-09T00:00:00Z", revision: 0 };

describe("upsert", () => {
  it("removes deleted rows and task keyed state", () => {
    expect(withoutId([{ id: "a" }, { id: "b" }], "a")).toEqual([{ id: "b" }]);
    expect(withoutKey({ a: 1, b: 2 }, "a")).toEqual({ b: 2 });
  });
  it("filters late snapshots of deleted tasks and chats without losing new rows", () => {
    const rows = [{ id: "a" }, { id: "b", chatSessionId: "gone" }, { id: "new" }];
    expect(liveTasks(rows, new Set(["a"]), new Set(["gone"]))).toEqual([{ id: "new" }]);
  });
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

  it("older updates cannot reopen a dismissed warning", () => {
    const dismissed: QuotaNoticeView = { ...notice, status: "dismissed", revision: 1 };
    expect(upsertQuotaNotice([dismissed], notice)).toEqual([dismissed]);
  });

  it("clears missing notices after reconnect and preserves live updates received during the fetch", () => {
    const nextWindow: QuotaNoticeView = { ...notice, id: "notice-2", endsAt: "2026-01-16T00:00:00Z" };
    const current = [notice, nextWindow];
    const merged = mergeQuotaNotices(current, [], [nextWindow]);

    expect(merged).toEqual([{ ...notice, status: "cleared" }, nextWindow]);
    expect(upsertQuotaNotice(merged, notice)).toEqual(merged);
  });

  it("drops duplicate messages and sorts by creation time", () => {
    const first = message("m1", "2026-01-01T00:00:00Z");
    const second = message("m2", "2026-01-02T00:00:00Z");
    expect(mergeMessages({ c: [second] }, "c", [first, second]).c).toEqual([first, second]);
  });
});
