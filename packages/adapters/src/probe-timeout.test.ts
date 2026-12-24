import { describe, expect, it, vi } from "vitest";
import { probeCliVersion } from "./error-classifier.js";

// Whether a real process beats a 1 ms timer depends on the machine, so execFile is replaced.
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: (_command: string, _args: string[], options: { timeout: number }, done: (error: Error) => void) =>
    done(Object.assign(new Error("Command failed"), { killed: options.timeout === 7 }))
}));

describe("probeCliVersion timeout", () => {
  it("reports a CLI that execFile had to end as timed out", async () => {
    expect(await probeCliVersion("cli", 7)).toMatchObject({ ok: false, timedOut: true });
  });

  it("does not call other failures a timeout", async () => {
    expect(await probeCliVersion("cli", 8)).toMatchObject({ ok: false, timedOut: false });
  });
});
