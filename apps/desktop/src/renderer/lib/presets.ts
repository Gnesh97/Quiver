import {
  ModelSelectionSchema,
  PermissionModeSchema,
  SkillRefSchema,
  TaskProfileIdSchema,
  type ModelSelection,
  type PermissionMode,
  type SkillRef,
  type TaskProfileId,
} from "@acp/shared";

export interface Preset {
  id: string;
  name: string;
  profile: TaskProfileId;
  selection?: ModelSelection;
  skills: SkillRef[];
  permissionMode: PermissionMode;
}

const key = "quiver.presets.v1";
const limit = 20;

function isPreset(value: unknown): value is Preset {
  if (!value || typeof value !== "object") return false;
  const preset = value as Partial<Preset>;
  return (
    typeof preset.id === "string" && preset.id.trim() !== "" &&
    typeof preset.name === "string" && preset.name.trim() !== "" &&
    TaskProfileIdSchema.safeParse(preset.profile).success &&
    ModelSelectionSchema.optional().safeParse(preset.selection).success &&
    Array.isArray(preset.skills) &&
    preset.skills.every(skill => SkillRefSchema.safeParse(skill).success) &&
    PermissionModeSchema.safeParse(preset.permissionMode).success
  );
}

export function loadPresets(storage?: Storage): Preset[] {
  try {
    const data: unknown = JSON.parse((storage ?? localStorage).getItem(key) ?? "[]");
    return Array.isArray(data) ? data.filter(isPreset).slice(0, limit) : [];
  } catch {
    return [];
  }
}

export function savePresets(presets: Preset[], storage?: Storage): void {
  try {
    (storage ?? localStorage).setItem(key, JSON.stringify(presets.slice(0, limit)));
  } catch {
    // Storage may be blocked or full.
  }
}

export function upsertPreset(presets: Preset[], preset: Preset): Preset[] {
  const name = preset.name.toLowerCase();
  return [preset, ...presets.filter(item => item.name.toLowerCase() !== name)].slice(0, limit);
}
