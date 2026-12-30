import { describe, expect, it } from "vitest";
import { shortcutFor } from "./shortcuts";

const press = (key: string, patch: Partial<Parameters<typeof shortcutFor>[0]> = {}) =>
  shortcutFor({ key, ctrlKey: true, metaKey: false, inTerminal: false, modalOpen: false, unsaved: false, ...patch });

describe("shortcutFor", () => {
  it("maps Ctrl or Cmd with F outside terminals and dialogs", () => {
    expect(press("f")).toBe("find");
    expect(press("F", { ctrlKey: false, metaKey: true })).toBe("find");
    expect(press("f", { inTerminal: true })).toBeNull();
    expect(press("f", { modalOpen: true })).toBeNull();
  });

  it("maps Ctrl or Cmd with K, B and J", () => {
    expect([press("k"), press("B"), press("j")]).toEqual(["palette", "sidebar", "terminal"]);
    expect(press("k", { ctrlKey: false, metaKey: true })).toBe("palette");
    expect(press("k", { ctrlKey: false })).toBeNull();
    expect(press("x")).toBeNull();
  });

  it("leaves the keys to the shell inside the terminal", () => {
    for (const key of ["k", "b", "j"]) expect(press(key, { inTerminal: true })).toBeNull();
  });

  it("does not move panels behind an open dialog", () => {
    expect(press("b", { modalOpen: true })).toBeNull();
    expect(press("j", { modalOpen: true })).toBeNull();
    expect(press("k", { modalOpen: true })).toBe("palette");
  });

  it("opens no palette over unsaved changes, which its commands would discard", () => {
    expect(press("k", { modalOpen: true, unsaved: true })).toBeNull();
  });
});
