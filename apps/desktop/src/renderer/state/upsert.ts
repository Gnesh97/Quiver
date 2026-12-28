import type { ChatMessage, ChatSession, DiffComment, InboxItem, ProviderState, QuotaNoticeView, Task } from "@acp/shared";
import type { daemonApi } from "../api";

export type TaskDetail = Awaited<ReturnType<typeof daemonApi.getTaskDetail>>;

export function upsertProvider(providers: ProviderState[], provider: ProviderState): ProviderState[] {
  return providers.some((p) => p.membershipId === provider.membershipId)
    ? providers.map((p) => p.membershipId === provider.membershipId ? provider : p)
    : [...providers, provider];
}

export function upsertComment(detail: TaskDetail | null, comment: DiffComment): TaskDetail | null {
  if (!detail || detail.task.id !== comment.taskId) return detail;
  const comments = detail.comments.some((item) => item.id === comment.id)
    ? detail.comments.map((item) => item.id === comment.id ? comment : item)
    : [...detail.comments, comment];
  return { ...detail, comments };
}

export function upsertById<T extends { id: string }>(items: T[], item: T): T[] {
  return items.some((entry) => entry.id === item.id)
    ? items.map((entry) => entry.id === item.id ? item : entry)
    : [...items, item];
}

export function upsertInboxItem(items: InboxItem[], item: InboxItem): InboxItem[] {
  const existing = items.find((entry) => entry.id === item.id);
  if (existing && existing.status !== "pending" && item.status === "pending") return items;
  return upsertById(items, item);
}

// A slow HTTP response must not overwrite a newer WebSocket update.
export function upsertNewest<T extends { id: string; updatedAt: string }>(items: T[], item: T): T[] {
  return items.some((entry) => entry.id === item.id && entry.updatedAt > item.updatedAt) ? items : upsertById(items, item);
}

export function upsertChatSession(sessions: ChatSession[], session: ChatSession): ChatSession[] {
  const current = sessions.find((entry) => entry.id === session.id);
  if (current && (current.leadState?.revision ?? 0) > (session.leadState?.revision ?? 0)) return sessions;
  return upsertNewest(sessions, session);
}

export function upsertTask(tasks: Task[], task: Task): Task[] {
  const current = tasks.find((entry) => entry.id === task.id);
  if (current && (current.selectionState?.revision ?? 0) > (task.selectionState?.revision ?? 0)) return tasks;
  return upsertNewest(tasks, task);
}

export function upsertQuotaNotice(notices: QuotaNoticeView[], notice: QuotaNoticeView): QuotaNoticeView[] {
  const current = notices.find((entry) => entry.id === notice.id);
  return current && current.revision >= notice.revision ? notices : upsertById(notices, notice);
}

export function mergeQuotaNotices(current: QuotaNoticeView[], snapshot: QuotaNoticeView[], live: QuotaNoticeView[]): QuotaNoticeView[] {
  const received = [...snapshot, ...live];
  const ids = new Set(received.map((notice) => notice.id));
  // Keep the last revision of a notice omitted by the server so a delayed copy cannot reopen it.
  return received.reduce(upsertQuotaNotice, current.map((notice) => ids.has(notice.id) ? notice : { ...notice, status: "cleared" }));
}
export function mergeMessages(byChat: Record<string, ChatMessage[]>, chatId: string, incoming: ChatMessage[]): Record<string, ChatMessage[]> {
  const current = byChat[chatId] ?? [];
  const fresh = incoming.filter((message) => !current.some((entry) => entry.id === message.id));
  if (fresh.length === 0) return byChat;
  return { ...byChat, [chatId]: [...current, ...fresh].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) };
}

export function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _removed, ...rest } = record;
  return rest;
}

export function withoutId<T extends { id: string }>(items: T[], id: string): T[] {
  return items.filter((item) => item.id !== id);
}

export function liveTasks<T extends { id: string; chatSessionId?: string | null }>(
  tasks: T[], deletedTasks: ReadonlySet<string>, deletedChats: ReadonlySet<string>
): T[] {
  return tasks.filter(({ id, chatSessionId }) => !deletedTasks.has(id) && !(chatSessionId && deletedChats.has(chatSessionId)));
}
