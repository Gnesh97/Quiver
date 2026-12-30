import { describe, expect, it } from "vitest";
import { serialSaves } from "./serial-saves";

describe("serialSaves", () => {
  it("runs saves in order, hands each the latest revision and survives a failed one", async () => {
    const saves = serialSaves();
    const seen: (number | undefined)[] = [];
    let release!: () => void;
    const first = saves.run("chat", async (revision) => {
      await new Promise<void>((resolve) => { release = resolve; });
      seen.push(revision);
      return 1;
    });
    const second = saves.run("chat", async (revision) => { seen.push(revision); throw new Error("no"); });
    const third = saves.run("chat", async (revision) => { seen.push(revision); return 2; });
    let settled = false;
    const idle = saves.idle().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await first;
    await expect(second).rejects.toThrow("no");
    await third;
    await idle;
    expect(seen).toEqual([undefined, 1, 1]);
  });
});
