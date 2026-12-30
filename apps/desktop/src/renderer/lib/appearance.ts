import { useSyncExternalStore } from "react";

export type IgorPlacement = "team-card" | "sidebar";

export interface AppearancePrefs {
  showIgor: boolean;
  igorFollowCursor: boolean;
  igorPlacement: IgorPlacement;
  reduceMotionOverride: boolean;
}

export const APPEARANCE_KEY = "quiver.appearance.v1";
export const DEFAULT_APPEARANCE_PREFS: AppearancePrefs = {
  showIgor: true,
  igorFollowCursor: true,
  igorPlacement: "team-card",
  reduceMotionOverride: false,
};

export function loadAppearancePrefs(storage?: Pick<Storage, "getItem"> | null): AppearancePrefs {
  const defaults = DEFAULT_APPEARANCE_PREFS;
  try {
    const source = storage === undefined ? globalThis.localStorage : storage;
    const raw = source?.getItem(APPEARANCE_KEY);
    if (!raw) return { ...defaults };

    const prefs: Partial<AppearancePrefs> = JSON.parse(raw);
    if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return { ...defaults };
    return {
      showIgor: typeof prefs.showIgor === "boolean" ? prefs.showIgor : defaults.showIgor,
      igorFollowCursor: typeof prefs.igorFollowCursor === "boolean" ? prefs.igorFollowCursor : defaults.igorFollowCursor,
      igorPlacement: prefs.igorPlacement === "sidebar" ? "sidebar" : defaults.igorPlacement,
      reduceMotionOverride: typeof prefs.reduceMotionOverride === "boolean"
        ? prefs.reduceMotionOverride
        : defaults.reduceMotionOverride,
    };
  } catch {
    return { ...defaults };
  }
}

export function saveAppearancePrefs(prefs: AppearancePrefs, storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const target = storage === undefined ? globalThis.localStorage : storage;
    target?.setItem(APPEARANCE_KEY, JSON.stringify(prefs));
  } catch {
    // Storage can be blocked or full. Preferences still apply for this session.
  }
}

let snapshot = loadAppearancePrefs();
const subscribers = new Set<() => void>();

function publish(next: AppearancePrefs): void {
  snapshot = next;
  subscribers.forEach((listener) => listener());
}

export function subscribe(listener: () => void): () => void {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}

export function getSnapshot(): AppearancePrefs {
  return snapshot;
}

export function setAppearancePrefs(next: AppearancePrefs): void {
  saveAppearancePrefs(next);
  publish(next);
}

function onStorage(event: StorageEvent): void {
  if (event.key === APPEARANCE_KEY) publish(loadAppearancePrefs());
}

globalThis.window?.addEventListener("storage", onStorage);
import.meta.hot?.dispose(() => globalThis.window?.removeEventListener("storage", onStorage));

export function useAppearancePrefs(): [AppearancePrefs, (next: AppearancePrefs) => void] {
  return [useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_APPEARANCE_PREFS), setAppearancePrefs];
}

export function applyReduceMotionAttribute(reduce: boolean, root?: HTMLElement | null): void {
  const element = root ?? document.documentElement;
  if (reduce) element.setAttribute("data-reduce-motion", "true");
  else element.removeAttribute("data-reduce-motion");
}
