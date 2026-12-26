import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { APP_ID } from "./app-id.js";

describe("APP_ID", () => {
  // The installer gives the shortcuts this id. Windows matches a window to its shortcut, and so to its icon, by it.
  it("is the id the installer is built with", () => {
    const builder = fs.readFileSync(new URL("../../../../electron-builder.yml", import.meta.url), "utf8");
    expect(/^appId: (\S+)$/m.exec(builder)?.[1]).toBe(APP_ID);
  });
});
