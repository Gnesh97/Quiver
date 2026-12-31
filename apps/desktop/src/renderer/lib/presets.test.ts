import { describe, expect, it, vi } from "vitest";
import { loadPresets, presetNameTaken, presetSkills, savePresets, upsertPreset, type Preset } from "./presets";

const preset: Preset = {
  id: "one",
  name: "Review",
  profile: "quick_fix",
  selection: { mode: "auto" },
  skills: [{ scope: "global", name: "review" }],
  permissionMode: "full_auto"
};

function storage(initial = ""): Storage {
  let value = initial;
  return {
    length: 1,
    key: () => null,
    clear: vi.fn(),
    removeItem: vi.fn(),
    getItem: () => value,
    setItem: (_, next) => { value = next; }
  };
}

describe("task presets", () => {
  it("round-trips presets with and without a model selection", () => {
    const store = storage();
    const presets = [preset, { ...preset, id: "two", name: "Fix", selection: undefined }];
    savePresets(presets, store);
    expect(loadPresets(store)).toEqual(presets);
  });

  it("returns an empty list for malformed JSON or a non-array", () => {
    expect(loadPresets(storage("{"))).toEqual([]);
    expect(loadPresets(storage("{}"))).toEqual([]);
  });

  it("skips an invalid record and keeps its neighbors", () => {
    const last = { ...preset, id: "two", name: "Fix" };
    const invalid = { ...preset, skills: [{ scope: "bad", name: "review" }] };
    expect(loadPresets(storage(JSON.stringify([preset, invalid, last])))).toEqual([preset, last]);
  });

  it("handles storage failures", () => {
    const store = storage();
    store.setItem = store.getItem = () => { throw new Error("Blocked"); };
    expect(() => savePresets([preset], store)).not.toThrow();
    expect(loadPresets(store)).toEqual([]);
  });

  it("replaces a matching name regardless of case without mutating the list", () => {
    const original = [preset];
    const replacement = { ...preset, id: "two", name: "REVIEW" };
    expect(upsertPreset(original, replacement)).toEqual([replacement]);
    expect(original).toEqual([preset]);
  });

  it("keeps the newest 20 presets", () => {
    const previous = Array.from({ length: 20 }, (_, index) => ({
      ...preset,
      id: String(index),
      name: String(index)
    }));
    expect(upsertPreset(previous, preset)).toEqual([preset, ...previous.slice(0, 19)]);
  });

  it("leaves another project's skills behind and tells a taken name", () => {
    const saved: Preset = { ...preset, workspaceId: "a", skills: [{ scope: "project", name: "fix" }, { scope: "global", name: "review" }] };
    expect(presetSkills(saved, "a")).toEqual(saved.skills);
    expect(presetSkills(saved, "b")).toEqual([{ scope: "global", name: "review" }]);
    expect(presetNameTaken([preset], " REVIEW ")).toBe(true);
    expect(presetNameTaken([preset], "Other")).toBe(false);
  });
});
