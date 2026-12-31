import { z } from "zod";
import { EffortLevelSchema, ModelSelectionSchema, type EffortLevel } from "./model-selection.js";

interface CatalogModel {
  model: string;
  efforts: readonly EffortLevel[];
  /** Offered unless the account's CLI reports an older version. */
  minCliVersion?: string;
}

const all = EffortLevelSchema.options;
const throughXhigh = all.slice(0, -1);
const throughHigh = all.slice(0, -2);
const luna = "gpt-6-luna";

// Intersection of Quiver's effort levels with the offline CLI catalogs.
// Codex 0.172.0-alpha.2: "debug models --bundled" (visible entries).
// Codex CLI 0.180.0 no longer shows gpt-5.5, gpt-5.6-sol or gpt-5.6-terra, so they are not offered.
// gpt-6.3-astra: openai/codex models-manager/models.json, needs Codex CLI 0.177.0 or newer.
// Claude Code 2.1.358: initialize.models (resolvedModel, supportedEffortLevels).
// Antigravity CLI 1.6.4: "agy models". Its slugs end in the effort; the adapter passes the base name
// with --effort. Orchestrator entries have no effort level, so they stay Auto-only.
// Account access may be narrower.
// Each list is shown as written: strongest first, by tier and then version (vendor model pages, 2026-12-31).
export const MANUAL_MODELS: Readonly<Record<string, readonly CatalogModel[]>> = {
  "codex-cli": [
    { model: "gpt-6.3-astra", efforts: all, minCliVersion: "0.177.0" },
    ...["gpt-6.2-astra", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol", "gpt-6.1-terra"]
      .map((model) => ({ model, efforts: all })),
    // Quiver's adapter also caps Luna at xhigh.
    { model: luna, efforts: throughXhigh },
    { model: "gpt-5.6-luna", efforts: all }
  ],
  "claude-code": ["claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]
    .map((model) => ({ model, efforts: all })),
  "antigravity-cli": [
    { model: "gemini-4-carbon", efforts: throughHigh },
    ...["gemini-4-neon", "gemini-helium", "gemini-4-hydrogen"].map((model) => ({ model, efforts: throughXhigh })),
    ...["claude-opus-5-5", "claude-sonnet-5-5"].map((model) => ({ model, efforts: throughHigh }))
  ]
};

/** No longer offered. A routing.yaml saved earlier may still name them, and must keep loading. */
const retired = new Set(["gpt-5.5", "gpt-5.6-sol", "gpt-5.6-terra"]);

export function manualModels(adapter: string): readonly CatalogModel[] {
  return Object.hasOwn(MANUAL_MODELS, adapter) ? MANUAL_MODELS[adapter]! : [];
}

/** Preserve the previous Auto behavior for routing.yaml entries outside the manual catalog. */
export function codexEfforts(model: string | null | undefined): readonly EffortLevel[] {
  return model === luna ? throughXhigh : all;
}

// New requests must use a known model/effort pair. Stored choices stay readable even if a model retires.
export const ModelSelectionInputSchema = ModelSelectionSchema.superRefine((pick, ctx) => {
  if (pick.mode === "auto") return;
  for (const slot of ["primary", "fallback"] as const) {
    const target = pick[slot];
    if (target && !Object.values(MANUAL_MODELS).some((models) => models.some((entry) =>
      entry.model === target.model && entry.efforts.includes(target.reasoningEffort)))) {
      ctx.addIssue({ code: "custom", path: [slot], message: "Unsupported model or effort." });
    }
  }
});

export const ModelEffortsSchema = z.record(z.string(), z.record(z.string(), z.array(EffortLevelSchema).nonempty()))
  .superRefine((config, ctx) => {
    for (const [adapter, models] of Object.entries(config)) {
      for (const [model, efforts] of Object.entries(models)) {
        if (adapter === "codex-cli" && retired.has(model)) continue;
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
