import { useState } from "react";
import { selectionSchema, type ModelCatalog, type ModelSelection } from "@acp/shared";
import { modelDraftKey } from "../lib/composer";

const auto: ModelSelection = { mode: "auto" };

export function useModelDrafts(workspace: string, catalog: ModelCatalog) {
  const [drafts, setDrafts] = useState<Record<string, ModelSelection | undefined>>({});
  const schema = selectionSchema(catalog);
  return (kind: Parameters<typeof modelDraftKey>[1], id?: string | null, inherited = auto) => {
    const key = modelDraftKey(workspace, kind, id);
    const override = drafts[key];
    const value = override ?? inherited;
    return {
      key, override, value, valid: schema.safeParse(value).success,
      onChange: (selection: ModelSelection) => setDrafts(prev => ({ ...prev, [key]: selection })),
      clear: () => setDrafts(prev => prev[key] === override ? { ...prev, [key]: undefined } : prev)
    };
  };
}
