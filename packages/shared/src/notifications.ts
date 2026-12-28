import { z } from "zod";

export const NotificationKindSchema = z.enum(["ready", "failed", "waiting", "spec"]);
export type NotificationKind = z.infer<typeof NotificationKindSchema>;

export const NotificationViewSchema = z.enum(["task", "chat", "specs"]);
export type NotificationView = z.infer<typeof NotificationViewSchema>;

export const NotificationTargetSchema = z.strictObject({
  workspaceId: z.string().min(1),
  view: NotificationViewSchema,
  targetId: z.string().min(1)
});
export type NotificationTarget = z.infer<typeof NotificationTargetSchema>;

export const NotificationRequestSchema = NotificationTargetSchema.extend({
  kind: NotificationKindSchema,
  project: z.string(),
  name: z.string()
});
export type NotificationRequest = z.infer<typeof NotificationRequestSchema>;

export const NotificationPrefsSchema = z.strictObject({
  enabled: z.boolean(),
  ready: z.boolean(),
  failed: z.boolean(),
  waiting: z.boolean(),
  spec: z.boolean()
});
export type NotificationPrefs = z.infer<typeof NotificationPrefsSchema>;
