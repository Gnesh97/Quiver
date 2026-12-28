import { expect, test } from "vitest";
import { DeleteInputSchema, WsServerMessageSchema } from "./schemas.js";

test("deletion consent requires explicit booleans and distinguishes stopping from discarding", () => {
  expect(DeleteInputSchema.parse({ discardChanges: true }).stopRunning).toBeUndefined();
  expect(DeleteInputSchema.safeParse({ stopRunning: "true" }).success).toBe(false);
  expect(DeleteInputSchema.safeParse({ force: true }).success).toBe(false);
});

test("deletion notifications identify the removed row", () => {
  for (const event of [
    { kind: "task.deleted", taskId: "task" },
    { kind: "chat.session.deleted", chatSessionId: "chat" }
  ]) expect(WsServerMessageSchema.parse(event)).toEqual(event);
});
