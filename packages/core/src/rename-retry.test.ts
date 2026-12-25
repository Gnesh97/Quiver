import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renameRetry } from "./rename-retry.js";

const fail = (code: string) => Object.assign(new Error(code), { code });

afterEach(() => vi.restoreAllMocks());

describe("renameRetry", () => {
  it("tries again while a file is locked", async () => {
    const rename = vi.spyOn(fs.promises, "rename")
      .mockRejectedValueOnce(fail("EPERM"))
      .mockRejectedValueOnce(fail("EBUSY"))
      .mockRejectedValueOnce(fail("EACCES"))
      .mockResolvedValue();
    await renameRetry("a", "b");
    expect(rename).toHaveBeenCalledTimes(4);
  });

  it("gives up after five tries", async () => {
    const rename = vi.spyOn(fs.promises, "rename").mockRejectedValue(fail("EBUSY"));
    await expect(renameRetry("a", "b")).rejects.toMatchObject({ code: "EBUSY" });
    expect(rename).toHaveBeenCalledTimes(5);
  });

  it("passes any other error straight through", async () => {
    const rename = vi.spyOn(fs.promises, "rename").mockRejectedValue(fail("EXDEV"));
    await expect(renameRetry("a", "b")).rejects.toMatchObject({ code: "EXDEV" });
    expect(rename).toHaveBeenCalledTimes(1);
  });
});
