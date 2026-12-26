import { z } from "zod";
import { EffortLevelSchema, ModelSelectionSchema, type EffortLevel } from "./model-selection.js";

interface CatalogModel {
  model: string;
  efforts: readonly EffortLevel[];
}

const all = EffortLevelSchema.options;
const throughXhigh = all.slice(0, -1);

// Intersection of Quiver's effort levels with the offline CLI catalogs.
// Codex 0.172.0-alpha.2: "debug models --bundled" (visible entries).
// Claude Code 2.1.358: initialize.models (resolvedModel, supportedEffortLevels).
// Account access may be narrower. Antigravity remains Auto-only.
export const MANUAL_MODELS: Readonly<Record<string, readonly CatalogModel[]>> = {
  "codex-cli": [
    ...["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra",
      "gpt-6-sol", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"].map((model) => ({ model, efforts: all })),
    // Quiver's adapter also caps Luna at xhigh.
    { model: "gpt-6-luna", efforts: throughXhigh },
    { model: "gpt-5.5", efforts: throughXhigh }
  ],
  "claude-code": ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-fable-5-2"]
    .map((model) => ({ model, efforts: all }))
};

export function manualModels(adapter: string): readonly CatalogModel[] {
  return Object.hasOwn(MANUAL_MODELS, adapter) ? MANUAL_MODELS[adapter]! : [];
}

/** Preserve the previous Auto behavior for routing.yaml entries outside the manual catalog. */
export function codexEfforts(model: string | null | undefined): readonly EffortLevel[] {
  if (model === "gpt-6.3-astra") return throughXhigh;
  return manualModels("codex-cli").find((entry) => entry.model === model)?.efforts ?? all;
}

export const ModelEffortsSchema = z.record(z.string(), z.record(z.string(), z.array(EffortLevelSchema).nonempty()))
  .superRefine((config, ctx) => {
    for (const [adapter, models] of Object.entries(config)) {
      for (const [model, efforts] of Object.entries(models)) {
        const entry = manualModels(adapter).find((candidate) => candidate.model === model);
        if (!entry || efforts.some((level) => !entry.efforts.includes(level))) {
          ctx.addIssue({ code: "custom", path: [adapter, model], message: "Unsupported model or effort." });
        }
      }
    }
  });
export type ModelEfforts = z.infer<typeof ModelEffortsSchema>;

export type ModelCatalog = Array<{
  accountId: string;
  adapter: string;
  models: CatalogModel[];
  backupAccountIds: string[];
}>;

/** Check against the current account configuration, including restrictions on shared quota. */
export function selectionSchema(catalog: ModelCatalog) {
  return ModelSelectionSchema.superRefine((selection, ctx) => {
    if (selection.mode === "auto") return;
    for (const slot of ["primary", "fallback"] as const) {
      const target = selection[slot];
      if (!target) continue;
      const account = catalog.find((a) => a.accountId === target.accountId);
      const entry = account?.models.find((m) => m.model === target.model);
      if (!entry?.efforts.includes(target.reasoningEffort)) {
        ctx.addIssue({ code: "custom", path: [slot], message: "Choose an available account, model and effort." });
      }
      if (slot === "primary" && selection.fallback && !account?.backupAccountIds.includes(selection.fallback.accountId)) {
        ctx.addIssue({ code: "custom", path: ["fallback", "accountId"], message: "Choose a different account for the backup." });
      }
    }
  });
}
