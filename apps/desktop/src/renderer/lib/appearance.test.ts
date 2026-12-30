import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppearanceSection } from "../components/settings/AppearanceSection";
import {
  APPEARANCE_KEY,
  DEFAULT_APPEARANCE_PREFS,
  applyReduceMotionAttribute,
  getSnapshot,
  loadAppearancePrefs,
  saveAppearancePrefs,
  setAppearancePrefs,
  subscribe,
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

describe("appearance store", () => {
  it("saves updates and notifies all subscribers with the same stable snapshot", () => {
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { setItem });
    const first = vi.fn(() => getSnapshot());
    const second = vi.fn();
    const stopFirst = subscribe(first);
    const stopSecond = subscribe(second);
    try {
      const next = { ...DEFAULT_APPEARANCE_PREFS, igorPlacement: "sidebar" } as const;
      setAppearancePrefs(next);
      expect(getSnapshot()).toEqual(next);
      expect(first.mock.results[0]?.value).toBe(getSnapshot());
      expect(getSnapshot()).toBe(getSnapshot());
      expect(second).toHaveBeenCalledOnce();
      expect(setItem).toHaveBeenCalledWith(APPEARANCE_KEY, JSON.stringify(next));

      stopFirst();
      setAppearancePrefs(DEFAULT_APPEARANCE_PREFS);
      expect(first).toHaveBeenCalledOnce();
      expect(second).toHaveBeenCalledTimes(2);
    } finally {
      stopFirst();
      stopSecond();
    }
  });

  it("reloads the matching preference key on storage events without writing it back", async () => {
    const events = new EventTarget();
    let raw: string | null = null;
    const storage = { getItem: () => raw, setItem: vi.fn() };
    vi.stubGlobal("window", events);
    vi.stubGlobal("localStorage", storage);
    vi.resetModules();
    const store = await import("./appearance");
    const dispatchStorage = (key: string) => events.dispatchEvent(Object.assign(new Event("storage"), {
      key, newValue: raw, storageArea: storage,
    }));
    const listener = vi.fn();
    const stop = store.subscribe(listener);
    try {
      raw = JSON.stringify({ showIgor: false });
      dispatchStorage("unrelated");
      expect(listener).not.toHaveBeenCalled();
      dispatchStorage(APPEARANCE_KEY);
      expect(listener).toHaveBeenCalledOnce();
      expect(store.getSnapshot()).toEqual({ ...DEFAULT_APPEARANCE_PREFS, showIgor: false });
      expect(storage.setItem).not.toHaveBeenCalled();

      raw = null;
      dispatchStorage(APPEARANCE_KEY);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(store.getSnapshot()).toEqual(DEFAULT_APPEARANCE_PREFS);
    } finally {
      stop();
    }
  });
});

it("labels the Igor placement group and preserves its two choices", () => {
  const html = renderToStaticMarkup(createElement(AppearanceSection, {
    prefs: DEFAULT_APPEARANCE_PREFS,
    onChange: () => {},
  }));
  expect(html).toContain('role="group" aria-label="Igor placement"');
  expect(html).toMatch(/aria-pressed="true"[^>]*>Team card</);
  expect(html).toMatch(/aria-pressed="false"[^>]*>Sidebar dock</);
});

it("sets and removes the motion override on the supplied or document root", () => {
  const root = { setAttribute: vi.fn(), removeAttribute: vi.fn() };
  vi.stubGlobal("document", { documentElement: root });
  applyReduceMotionAttribute(true, root as unknown as HTMLElement);
  expect(root.setAttribute).toHaveBeenCalledWith("data-reduce-motion", "true");
  applyReduceMotionAttribute(false);
  expect(root.removeAttribute).toHaveBeenCalledWith("data-reduce-motion");
});
