import { z } from "zod";
import { ModelSelectionInputSchema } from "./model-catalog.js";
import { ModelSelectionSchema } from "./model-selection.js";

export const SafeRelPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((p) => {
    const norm = p.replace(/\\/g, "/");
    if (norm.startsWith("/") || /^[a-zA-Z]:/.test(norm)) return false;
    return !norm.split("/").some((seg) => seg === "..");
  }, "Path must stay relative inside the repository");

export const MAX_VAULT_EDITS = 12;
export const MAX_VAULT_EDIT_BYTES = 128 * 1024;
export const MAX_VAULT_TOTAL_BYTES = 512 * 1024;
const utf8Encoder = new TextEncoder();
const utf8ByteLength = (value: string): number => utf8Encoder.encode(value).byteLength;

export const VaultSyncModeSchema = z.enum(["preview", "direct_undo"]);
export type VaultSyncMode = z.infer<typeof VaultSyncModeSchema>;

export const VaultConfigSchema = z.object({
  version: z.literal(1).default(1),
  rootPath: z.string().trim().min(1).max(1000).nullable().default(null),
  sharedFolders: z.array(SafeRelPathSchema).max(16).default([]),
  mode: VaultSyncModeSchema.default("preview"),
  autoQueueOnDone: z.boolean().default(false),
  commitChanges: z.boolean().default(true),
  selection: ModelSelectionSchema.default({ mode: "auto" })
});
export type VaultConfig = z.infer<typeof VaultConfigSchema>;

export const UpdateVaultConfigInputSchema = z.object({
  rootPath: z.string().trim().min(1).max(1000).nullable().optional(),
  sharedFolders: z.array(SafeRelPathSchema).max(16).optional(),
  mode: VaultSyncModeSchema.optional(),
  autoQueueOnDone: z.boolean().optional(),
  commitChanges: z.boolean().optional(),
  selection: ModelSelectionInputSchema.optional()
});
export type UpdateVaultConfigInput = z.infer<typeof UpdateVaultConfigInputSchema>;

export const UpdateWorkspaceVaultInputSchema = z.object({
  vaultSubpath: SafeRelPathSchema.nullable()
});
export type UpdateWorkspaceVaultInput = z.infer<typeof UpdateWorkspaceVaultInputSchema>;

export const VaultEditActionSchema = z.enum(["create", "update"]);
export type VaultEditAction = z.infer<typeof VaultEditActionSchema>;

export const VaultCliEditSchema = z.object({
  relPath: SafeRelPathSchema,
  action: VaultEditActionSchema,
  summary: z.string().trim().min(1).max(300),
  content: z.string().refine(
    (value) => utf8ByteLength(value) <= MAX_VAULT_EDIT_BYTES,
    `Vault edit content must not exceed ${MAX_VAULT_EDIT_BYTES} bytes`
  )
});
export type VaultCliEdit = z.infer<typeof VaultCliEditSchema>;

export const VaultCliOutputSchema = z.object({
  summary: z.string().trim().min(1).max(500),
  edits: z.array(VaultCliEditSchema).max(MAX_VAULT_EDITS)
}).refine(
  (value) => value.edits.reduce((sum, edit) => sum + utf8ByteLength(edit.content), 0) <= MAX_VAULT_TOTAL_BYTES,
  `Total vault edit content must not exceed ${MAX_VAULT_TOTAL_BYTES} bytes`
);
export type VaultCliOutput = z.infer<typeof VaultCliOutputSchema>;

export const VaultEditSchema = VaultCliEditSchema.extend({
  baseHash: z.string().nullable().default(null),
  appliedHash: z.string().nullable().default(null)
});
export type VaultEdit = z.infer<typeof VaultEditSchema>;

export const VaultSyncStatusSchema = z.enum([
  "running",
  "pending_review",
  "applying",
  "applied",
  "undoing",
  "undone",
  "discarded",
  "failed"
]);
export type VaultSyncStatus = z.infer<typeof VaultSyncStatusSchema>;

export const VaultSyncRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1).nullable().default(null),
  status: VaultSyncStatusSchema,
  mode: VaultSyncModeSchema,
  vaultSubpath: z.string().min(1),
  summary: z.string(),
  edits: z.array(VaultEditSchema).default([]),
  commitSha: z.string().nullable().default(null),
  undoNotice: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type VaultSyncRecord = z.infer<typeof VaultSyncRecordSchema>;

export const StartVaultSyncInputSchema = z.object({
  taskId: z.string().trim().min(1).optional(),
  mode: VaultSyncModeSchema.optional()
});
export type StartVaultSyncInput = z.infer<typeof StartVaultSyncInputSchema>;
