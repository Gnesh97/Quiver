import path from "node:path";
import { describe, expect, it } from "vitest";
import { userDataDir } from "./user-data.js";

describe("userDataDir", () => {
  it("stays where installed copies keep their database, settings and saved token", () => {
    expect(userDataDir("appData")).toBe(path.join("appData", "gnsh-orchestrator"));
  });
});
