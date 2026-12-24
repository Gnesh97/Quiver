import { describe, expect, it } from "vitest";
import { windowChrome } from "./window-options.js";

describe("windowChrome", () => {
  it("draws the window buttons over the app on Windows and Linux", () => {
    for (const platform of ["win32", "linux"] as const) {
      expect(windowChrome(platform)).toEqual({
        minWidth: 900,
        titleBarStyle: "hidden",
        titleBarOverlay: { color: "#393053", symbolColor: "#F4F2FA", height: 36 }
      });
    }
  });

  it("keeps the macOS traffic lights and adds no overlay", () => {
    expect(windowChrome("darwin")).toEqual({ minWidth: 900, titleBarStyle: "hidden" });
  });
});
