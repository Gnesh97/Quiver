import { describe, expect, it } from "vitest";
import { shortenDisplayPath } from "./path-shorten";

describe("shortenDisplayPath", () => {
  it.each([
    ["/Users/alice/skills/read", "~/skills/read"],
    ["/home/bob/skills/read", "~/skills/read"],
    [String.raw`C:\Users\Gnesh\skills\read`, String.raw`~\skills\read`],
    ["C:/Users/Gnesh/skills/read", "~/skills/read"],
    ["d:/uSeRs/alice/skills/read", "~/skills/read"],
    ["/Users/alice", "~"],
    ["/home/bob/", "~"],
    [String.raw`C:\Users\Gnesh`, "~"],
  ])("displays %s as %s", (path, expected) => {
    expect(shortenDisplayPath(path)).toBe(expected);
  });

  it.each(["", "/", "/home", "/tmp/read", "skills/read", "x:/odd//path/"])("leaves %j unchanged when it fits", (path) => {
    expect(shortenDisplayPath(path)).toBe(path);
  });

  it("keeps the first folder and the last two parts", () => {
    const middle = "a-very-long-intermediate-folder";
    expect(shortenDisplayPath(`/home/bob/skills/${middle}/read/SKILL.md`)).toBe("~/skills/…/read/SKILL.md");
    expect(shortenDisplayPath(`/opt/${middle}/read/SKILL.md`, 20)).toBe("/opt/…/read/SKILL.md");
    expect(shortenDisplayPath(`C:\\Tools\\${middle}\\read\\SKILL.md`)).toBe(String.raw`C:\Tools\…\read\SKILL.md`);
    expect(shortenDisplayPath(`C:\\Users\\Gnesh\\skills\\${middle}\\read\\SKILL.md`)).toBe(String.raw`~\skills\…\read\SKILL.md`);
  });

  it("keeps the last two parts when the first folder cannot fit", () => {
    expect(shortenDisplayPath("~/a-very-long-first-folder/middle/read/SKILL.md", 17)).toBe("~/…/read/SKILL.md");
  });

  it("keeps the end of a long file name", () => {
    expect(shortenDisplayPath("~/skills/middle/read/a-very-long-name.md", 19)).toBe("~/skills/…g-name.md");
    expect(shortenDisplayPath("a-very-long-name.md", 8)).toBe("…name.md");
  });

  it("counts code points and clips without splitting emoji", () => {
    expect(shortenDisplayPath("/home/bob/📚/é", 5)).toBe("~/📚/é");
    expect(shortenDisplayPath("~/📚/middle/long-folder/abcdef😀🚀.md", 10)).toBe("~/📚/…😀🚀.md");
  });

  it("handles tiny budgets and paths without folder names", () => {
    expect(shortenDisplayPath("", 0)).toBe("");
    expect(shortenDisplayPath("///", 2)).toBe("/…");
    expect(shortenDisplayPath("C:/Tools/SKILL.md", 1)).toBe("…");
  });
});
