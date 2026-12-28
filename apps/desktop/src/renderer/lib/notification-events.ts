import type { Artifact, ChatSession, NotificationKind, NotificationRequest, Task, WsServerMessage } from "@acp/shared";

export type SeenStatuses = Map<string, string>;
export type NotificationDraft = Omit<NotificationRequest, "project">;

export function remember(seen: SeenStatuses, snapshot: {
  tasks?: Pick<Task, "id" | "status">[];
  chats?: Pick<ChatSession, "id" | "status">[];
  specs?: Pick<Artifact, "id" | "kind" | "payload">[];
}): void {
  for (const task of snapshot.tasks ?? []) {
    seen.set(`task:${task.id}`, task.status);
  }
  for (const chat of snapshot.chats ?? []) {
    seen.set(`chat:${chat.id}`, chat.status);
  }
  for (const spec of snapshot.specs ?? []) {
    if (spec.kind === "spec" && typeof spec.payload.status === "string") {
      seen.set(`spec:${spec.id}`, spec.payload.status);
    }
  }
}

export function forget(seen: SeenStatuses, kind: "task" | "chat" | "spec", id: string): void {
  seen.delete(`${kind}:${id}`);
}

export function notificationFor(seen: SeenStatuses, msg: WsServerMessage, hydrated: boolean): NotificationDraft | null {
  let key: string;
  let nextStatus: string;
  let kind: NotificationKind | undefined;
  let target: Omit<NotificationDraft, "kind">;

  if (msg.kind === "task.updated") {
    const { id, workspaceId, status, prompt } = msg.task;
    key = `task:${id}`;
    nextStatus = status;
    target = { workspaceId, view: "task", targetId: id, name: prompt };
    if (status === "ready_to_merge") kind = "ready";
    if (status === "failed") kind = "failed";
    if (status === "needs_approval") kind = "waiting";
  } else if (msg.kind === "chat.session.updated") {
    const { id, workspaceId, status, title } = msg.session;
    key = `chat:${id}`;
    nextStatus = status;
    target = { workspaceId, view: "chat", targetId: id, name: title };
    if (status === "awaiting_model") kind = "waiting";
  } else if (msg.kind === "artifact.created" || msg.kind === "artifact.updated") {
    const { id, workspaceId, payload } = msg.artifact;
    if (msg.artifact.kind !== "spec" || typeof payload.status !== "string") return null;
    key = `spec:${id}`;
    nextStatus = payload.status;
    const name = typeof payload.request === "string" ? payload.request : "";
    target = { workspaceId, view: "specs", targetId: id, name };
    if (nextStatus === "awaiting_model") kind = "waiting";
    if (nextStatus === "awaiting_approval") kind = "spec";
  } else {
    return null;
  }

  const prev = seen.get(key);
  seen.set(key, nextStatus);
  if (!hydrated || !kind || prev === nextStatus) return null;
  if (prev === undefined && (msg.kind === "chat.session.updated" || msg.kind === "artifact.updated")) return null;
  return { ...target, kind };
}
