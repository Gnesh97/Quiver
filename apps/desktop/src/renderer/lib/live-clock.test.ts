import { expect, it, vi } from "vitest";
import { isDocumentVisible, secondTick, tickTextContent, visibleClock, type ClockStore } from "./live-clock";

function fixture() {
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const view = Object.assign(new EventTarget(), { document }) as unknown as Window;
  const listeners = new Set<() => void>();
  let now = 0;
  const clock: ClockStore<number> = {
    getSnapshot: () => now,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
  return {
    clock, view, document, listeners,
    tick() {
      now += 1_000;
      listeners.forEach((listener) => listener());
    }
  };
}

it("treats a missing document as visible", () => {
  expect(isDocumentVisible()).toBe(true);
});

it("pauses while hidden, refreshes once on return and removes subscriptions", () => {
  const { clock, view, document, listeners, tick } = fixture();
  const store = visibleClock(clock, view);
  expect(visibleClock(clock, view)).toBe(store);
  const listener = vi.fn();
  const stop = store.subscribe(listener);
  expect(listeners.size).toBe(1);
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  expect(listeners.size).toBe(0);
  tick();
  expect(listener).not.toHaveBeenCalled();
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  view.dispatchEvent(new Event("pageshow"));
  expect(listener).toHaveBeenCalledTimes(1);
  view.dispatchEvent(new Event("pagehide"));
  expect(listeners.size).toBe(0);
  view.dispatchEvent(new Event("pageshow"));
  expect(listener).toHaveBeenCalledTimes(2);
  stop();
  view.dispatchEvent(new Event("pagehide"));
  view.dispatchEvent(new Event("pageshow"));
  document.dispatchEvent(new Event("visibilitychange"));
  expect(listeners.size).toBe(0);
  expect(listener).toHaveBeenCalledTimes(2);
});

it("writes only changed text and stops updating after ref cleanup", () => {
  const { clock, view, tick, listeners } = fixture();
  const write = vi.fn();
  let text = "";
  const node = {
    ownerDocument: { defaultView: view },
    get textContent() { return text; },
    set textContent(value: string) { text = value; write(value); }
  } as unknown as HTMLElement;
  const cleanup = tickTextContent((now) => String(Math.floor(now / 2_000)), true, clock)(node);
  expect(node.textContent).toBe("0");
  tick();
  expect(write).toHaveBeenCalledTimes(1);
  tick();
  expect(node.textContent).toBe("1");
  cleanup?.();
  expect(listeners.size).toBe(0);
  tick();
  tick();
  expect(node.textContent).toBe("1");
  expect(tickTextContent(String, false, clock)(node)).toBeUndefined();
  expect(node.textContent).toBe("4000");
  expect(listeners.size).toBe(0);
});

it("shares one interval until the last listener leaves", () => {
  vi.useFakeTimers();
  const listener = vi.fn();
  const first = secondTick.subscribe(listener);
  const second = secondTick.subscribe(vi.fn());
  try {
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(listener).toHaveBeenCalledTimes(1);
    first();
    expect(vi.getTimerCount()).toBe(1);
    second();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    first();
    second();
    vi.useRealTimers();
  }
});
