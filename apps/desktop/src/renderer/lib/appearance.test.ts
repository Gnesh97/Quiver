import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APPEARANCE_KEY,
  DEFAULT_APPEARANCE_PREFS,
  applyReduceMotionAttribute,
  loadAppearancePrefs,
  saveAppearancePrefs,
} from "./appearance";

afterEach(() => vi.unstubAllGlobals());

describe("appearance preferences", () => {
  it("uses defaults for missing storage and missing entries", () => {
    expect(DEFAULT_APPEARANCE_PREFS).toEqual({
      showIgor: true,
      igorFollowCursor: true,
      igorPlacement: "team-card",
      reduceMotionOverride: false,
    });
    expect(loadAppearancePrefs(null)).toEqual(DEFAULT_APPEARANCE_PREFS);
    expect(loadAppearancePrefs({ getItem: () => null })).toEqual(DEFAULT_APPEARANCE_PREFS);
    expect(() => saveAppearancePrefs(DEFAULT_APPEARANCE_PREFS, null)).not.toThrow();
  });

  it("merges valid fields and ignores invalid types and placement", () => {
    const getItem = () => JSON.stringify({ showIgor: false, igorFollowCursor: 0, igorPlacement: "other" });
    expect(loadAppearancePrefs({ getItem })).toEqual({ ...DEFAULT_APPEARANCE_PREFS, showIgor: false });
  });

  it("round-trips all preferences through local storage", () => {
    const prefs = { showIgor: false, igorFollowCursor: false, igorPlacement: "sidebar", reduceMotionOverride: true } as const;
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { setItem, getItem: () => setItem.mock.calls[0]?.[1] ?? null });
    saveAppearancePrefs(prefs);
    expect(setItem).toHaveBeenCalledWith("quiver.appearance.v1", JSON.stringify(prefs));
    expect(APPEARANCE_KEY).toBe("quiver.appearance.v1");
    expect(loadAppearancePrefs()).toEqual(prefs);
  });

  it.each(["{", "null", "[]", "42"])("recovers from invalid data %s", (raw) => {
    expect(loadAppearancePrefs({ getItem: () => raw })).toEqual(DEFAULT_APPEARANCE_PREFS);
  });

  it("handles storage access and quota errors", () => {
    const fail = () => { throw new Error("Storage denied"); };
    expect(loadAppearancePrefs({ getItem: fail })).toEqual(DEFAULT_APPEARANCE_PREFS);
    expect(() => saveAppearancePrefs(DEFAULT_APPEARANCE_PREFS, { setItem: fail })).not.toThrow();
  });
});

it("sets and removes the motion override on the supplied or document root", () => {
  const root = { setAttribute: vi.fn(), removeAttribute: vi.fn() };
  vi.stubGlobal("document", { documentElement: root });
  applyReduceMotionAttribute(true, root as unknown as HTMLElement);
  expect(root.setAttribute).toHaveBeenCalledWith("data-reduce-motion", "true");
  applyReduceMotionAttribute(false);
  expect(root.removeAttribute).toHaveBeenCalledWith("data-reduce-motion");
});
