import { expect, it } from "vitest";
import { ArtifactSchema, ChatSessionSchema, TaskSchema, type TaskStatus, type WsServerMessage } from "@acp/shared";
import { forget, notificationFor, remember } from "./notification-events.js";

const createdAt = "2026-01-01T00:00:00.000Z";
const task = (status: TaskStatus, workspaceId = "home") => ({
  kind: "task.updated",
  task: TaskSchema.parse({
    id: "1", workspaceId, status, prompt: "Fix login", worktreePath: null, branchName: null,
    createdAt, updatedAt: createdAt
  })
} as const);
const chat = (status: "idle" | "awaiting_model") => ({
  kind: "chat.session.updated",
  session: ChatSessionSchema.parse({
    id: "1", workspaceId: "home", status, title: "Review", createdAt, updatedAt: createdAt
  })
} as const);
const spec = (payload: Record<string, unknown>) => ArtifactSchema.parse({
  id: "1", workspaceId: "home", kind: "spec", title: "Plan", taskId: null, runId: null, payload, createdAt
});

it("seeds all three entity types and records pre-hydration changes silently", () => {
  const seen = new Map<string, string>();
  remember(seen, {
    tasks: [task("running").task],
    chats: [chat("idle").session],
    specs: [spec({ status: "running" })]
  });
  expect(seen).toEqual(new Map([["task:1", "running"], ["chat:1", "idle"], ["spec:1", "running"]]));
  const messages: WsServerMessage[] = [
    task("failed"), chat("awaiting_model"),
    { kind: "artifact.created", artifact: spec({ status: "awaiting_approval" }) }
  ];
  for (const msg of messages) {
    expect(notificationFor(seen, msg, false)).toBeNull();
    expect(notificationFor(seen, msg, true)).toBeNull();
  }
});

it("overwrites stale statuses on resync before the next WS update", () => {
  const seen = new Map([["task:1", "running"]]);
  const msg = task("ready_to_merge");
  remember(seen, { tasks: [msg.task] });
  expect(notificationFor(seen, msg, true)).toBeNull();
});

it("emits once per live transition and preserves the other workspace", () => {
  const seen = new Map([["task:1", "running"]]);
  const msg = task("ready_to_merge", "other");
  expect(notificationFor(seen, msg, true)).toEqual({
    workspaceId: "other", view: "task", targetId: "1", kind: "ready", name: "Fix login"
  });
  expect(notificationFor(seen, msg, true)).toBeNull();
  expect(notificationFor(seen, task("done", "other"), true)).toBeNull();
  expect(seen.get("task:1")).toBe("done");
});

it.each([["needs_approval", "waiting"], ["failed", "failed"], ["ready_to_merge", "ready"]] as const)(
  "emits on the first live task event in %s and suppresses repeats",
  (status, kind) => {
    const seen = new Map<string, string>();
    const msg = task(status);
    expect(notificationFor(seen, msg, true)).toEqual({
      workspaceId: "home", view: "task", targetId: "1", kind, name: "Fix login"
    });
    expect(notificationFor(seen, msg, true)).toBeNull();
  }
);

it("uses the chat title when waiting for a model", () => {
  const seen = new Map([["chat:1", "running"]]);
  expect(notificationFor(seen, chat("awaiting_model"), true)).toEqual({
    workspaceId: "home", view: "chat", targetId: "1", kind: "waiting", name: "Review"
  });
});

it("records unseen chat and spec updates silently, then notifies on real transitions", () => {
  const seen = new Map<string, string>();
  const paused = chat("awaiting_model");
  const approval = { kind: "artifact.updated", artifact: spec({ status: "awaiting_approval" }) } as const;

  expect(notificationFor(seen, paused, true)).toBeNull();
  expect(notificationFor(seen, approval, true)).toBeNull();
  expect(seen.get("chat:1")).toBe("awaiting_model");
  expect(seen.get("spec:1")).toBe("awaiting_approval");

  expect(notificationFor(seen, chat("idle"), true)).toBeNull();
  expect(notificationFor(seen, paused, true)?.kind).toBe("waiting");
  expect(notificationFor(seen, {
    kind: "artifact.updated", artifact: spec({ status: "awaiting_model" })
  }, true)?.kind).toBe("waiting");
});

it("notifies when a new spec is created awaiting approval", () => {
  const seen = new Map<string, string>();
  expect(notificationFor(seen, {
    kind: "artifact.created", artifact: spec({ status: "awaiting_approval" })
  }, true)?.kind).toBe("spec");
});

it("distinguishes model and approval waits for a spec", () => {
  const seen = new Map<string, string>();
  expect(notificationFor(seen, {
    kind: "artifact.created", artifact: spec({ status: "awaiting_model", request: "Add search" })
  }, true)).toEqual({
    workspaceId: "home", view: "specs", targetId: "1", kind: "waiting", name: "Add search"
  });
  expect(notificationFor(seen, {
    kind: "artifact.updated", artifact: spec({ status: "awaiting_approval", request: 42 })
  }, true)).toEqual({
    workspaceId: "home", view: "specs", targetId: "1", kind: "spec", name: ""
  });
});

it("ignores unrelated messages, non-spec artifacts and invalid spec statuses", () => {
  const seen = new Map<string, string>();
  const artifacts = [
    { ...spec({ status: "awaiting_model" }), kind: "audit_report" as const },
    spec({ status: 42 })
  ];
  remember(seen, { specs: artifacts });
  for (const artifact of artifacts) {
    expect(notificationFor(seen, { kind: "artifact.updated", artifact }, true)).toBeNull();
  }
  expect(notificationFor(seen, { kind: "skills.changed" }, true)).toBeNull();
  expect(seen.size).toBe(0);
});

it("forgets only the deleted entity and allows its next event to notify", () => {
  const seen = new Map([["task:1", "failed"], ["chat:1", "idle"]]);
  forget(seen, "task", "1");
  expect(seen.get("task:1")).toBeUndefined();
  expect(seen.get("chat:1")).toBe("idle");
  expect(notificationFor(seen, task("failed"), true)?.kind).toBe("failed");
});
