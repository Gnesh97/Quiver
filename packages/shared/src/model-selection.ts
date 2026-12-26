import { z } from "zod";

export const EffortLevelSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type EffortLevel = z.infer<typeof EffortLevelSchema>;

export const ModelTargetSchema = z.strictObject({
  accountId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  model: z.string().trim().min(1).max(128),
  reasoningEffort: EffortLevelSchema
});
export type ModelTarget = z.infer<typeof ModelTargetSchema>;

export const ModelSelectionSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("auto") }),
  z.strictObject({
    mode: z.literal("pinned"),
    primary: ModelTargetSchema,
    fallback: ModelTargetSchema.nullable()
  })
]).refine((pick) => pick.mode === "auto" || pick.primary.accountId !== pick.fallback?.accountId,
  { message: "Choose a different account for the backup.", path: ["fallback", "accountId"] });
export type ModelSelection = z.infer<typeof ModelSelectionSchema>;

export const SelectionStateSchema = z.strictObject({
  selection: ModelSelectionSchema,
  activeSlot: z.enum(["primary", "fallback"]).nullable(),
  nextSelection: ModelSelectionSchema.nullable(),
  revision: z.number().int().nonnegative()
}).refine(({ selection, activeSlot }) => activeSlot === null ||
  (selection.mode === "pinned" && selection[activeSlot] !== null), "Missing active model");
export type SelectionState = z.infer<typeof SelectionStateSchema>;

export function initialSelectionState(selection: ModelSelection = { mode: "auto" }): SelectionState {
  return { selection, activeSlot: null, nextSelection: null, revision: 0 };
}
