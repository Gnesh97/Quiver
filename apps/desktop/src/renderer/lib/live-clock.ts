export interface ClockStore<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

const listeners = new Set<() => void>();
let interval: ReturnType<typeof setInterval> | undefined;

export const secondTick: ClockStore<number> = {
  getSnapshot: () => Date.now(),
  subscribe(listener) {
    const notify = () => listener();
    listeners.add(notify);
    if (listeners.size === 1) {
      interval = setInterval(() => listeners.forEach((tick) => tick()), 1_000);
    }
    return () => {
      listeners.delete(notify);
      if (listeners.size === 0) clearInterval(interval);
    };
  }
};

export function isDocumentVisible(view?: Pick<Window, "document">): boolean {
  const document = view?.document ?? globalThis.document;
  return document?.visibilityState !== "hidden";
}

const cache = new WeakMap<ClockStore<unknown>, WeakMap<Window, ClockStore<unknown>>>();

export function visibleClock<T>(clock: ClockStore<T>, view: Window): ClockStore<T> {
  let byWindow = cache.get(clock);
  if (!byWindow) {
    byWindow = new WeakMap();
    cache.set(clock, byWindow);
  }
  const existing = byWindow.get(view);
  if (existing) return existing as ClockStore<T>;

  const store: ClockStore<T> = {
    getSnapshot: () => clock.getSnapshot(),
    subscribe(listener) {
      let pageHidden = false;
      let stop = isDocumentVisible(view) ? clock.subscribe(listener) : undefined;
      const sync = () => {
        if (pageHidden || !isDocumentVisible(view)) {
          stop?.();
          stop = undefined;
        } else if (!stop) {
          stop = clock.subscribe(listener);
          listener();
        }
      };
      const hide = () => {
        pageHidden = true;
        sync();
      };
      const show = () => {
        pageHidden = false;
        sync();
      };
      view.document?.addEventListener("visibilitychange", sync);
      view.addEventListener("pagehide", hide);
      view.addEventListener("pageshow", show);
      return () => {
        view.document?.removeEventListener("visibilitychange", sync);
        view.removeEventListener("pagehide", hide);
        view.removeEventListener("pageshow", show);
        stop?.();
      };
    }
  };
  byWindow.set(view, store);
  return store;
}

export function tickTextContent(
  format: (nowMs: number) => string,
  live: boolean,
  clock: ClockStore<number> = secondTick
): (node: HTMLElement | null) => (() => void) | void {
  return (node) => {
    if (!node) return;
    const write = () => {
      const text = format(clock.getSnapshot());
      if (node.textContent !== text) node.textContent = text;
    };
    write();
    if (live) return visibleClock(clock, node.ownerDocument.defaultView ?? window).subscribe(write);
  };
}
