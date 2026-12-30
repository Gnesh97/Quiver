import { describe, expect, it } from "vitest";
import { emptyChatWorkDraft } from "./ChatWork";

describe("emptyChatWorkDraft", () => {
  it("defaults to auto_edit and honors an explicit permission mode", () => {
    expect(emptyChatWorkDraft().permissionMode).toBe("auto_edit");
    expect(emptyChatWorkDraft("ask").permissionMode).toBe("ask");
    expect(emptyChatWorkDraft("full_auto").permissionMode).toBe("full_auto");
  });
});
