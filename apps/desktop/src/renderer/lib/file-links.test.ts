import { describe, expect, it } from "vitest";
import {
  baseFileName,
  disambiguateFilePaths,
  formatFileChipLabel,
  isAbsoluteFilePath,
  isWindowsPath,
  parseFileLocation
} from "./file-links";

describe("isWindowsPath and isAbsoluteFilePath", () => {
  it("recognizes Windows drive and UNC paths", () => {
    expect(isWindowsPath(String.raw`C:\repo\src\app.ts`)).toBe(true);
    expect(isWindowsPath("D:/work/notes.md")).toBe(true);
    expect(isWindowsPath(String.raw`\\server\share\file.txt`)).toBe(true);
    expect(isWindowsPath("src/app.ts")).toBe(false);
    expect(isWindowsPath("/Users/dev/app.ts")).toBe(false);
  });

  it("recognizes POSIX and Windows absolute paths", () => {
    expect(isAbsoluteFilePath("/Users/dev/app.ts")).toBe(true);
    expect(isAbsoluteFilePath(String.raw`C:\repo\app.ts`)).toBe(true);
    expect(isAbsoluteFilePath(String.raw`\\host\share\a.md`)).toBe(true);
    expect(isAbsoluteFilePath("//host/share")).toBe(false);
    expect(isAbsoluteFilePath("apps/desktop/src/App.tsx")).toBe(false);
  });
});

describe("baseFileName", () => {
  it("returns the last NFC-normalized segment for both slash styles", () => {
    expect(baseFileName(String.raw`C:\repo\src\App.tsx`)).toBe("App.tsx");
    expect(baseFileName("/Users/dev/project/")).toBe("project");
    expect(baseFileName("/tmp/cafe\u0301.md")).toBe("café.md");
  });
});

describe("parseFileLocation", () => {
  it("splits line, column, and range suffixes", () => {
    expect(parseFileLocation("src/app.ts")).toEqual({ path: "src/app.ts" });
    expect(parseFileLocation("src/app.ts:42")).toEqual({ path: "src/app.ts", line: 42 });
    expect(parseFileLocation("src/app.ts:42:7")).toEqual({ path: "src/app.ts", line: 42, column: 7 });
    expect(parseFileLocation("src/app.ts:42-50")).toEqual({ path: "src/app.ts", line: 42, endLine: 50 });
  });

  it("splits line anchor hashes and keeps Windows drive colons intact", () => {
    expect(parseFileLocation(String.raw`C:\repo\app.ts:12:3`)).toEqual({
      path: String.raw`C:\repo\app.ts`,
      line: 12,
      column: 3
    });
    expect(parseFileLocation("src/app.ts#L18")).toEqual({ path: "src/app.ts", line: 18 });
    expect(parseFileLocation("src/app.ts#L18-L24")).toEqual({ path: "src/app.ts", line: 18, endLine: 24 });
  });

  it("ignores non-positive numbers and reversed ranges", () => {
    expect(parseFileLocation("src/app.ts:0")).toEqual({ path: "src/app.ts" });
    expect(parseFileLocation("src/app.ts:10:0")).toEqual({ path: "src/app.ts", line: 10 });
    expect(parseFileLocation("src/app.ts:20-10")).toEqual({ path: "src/app.ts", line: 20 });
    expect(parseFileLocation("src/app.ts:15-15")).toEqual({ path: "src/app.ts", line: 15 });
  });
});

describe("disambiguateFilePaths and formatFileChipLabel", () => {
  it("adds the shortest unique parent folder only when filenames collide", () => {
    const unique = disambiguateFilePaths(["/repo/src/App.tsx", "/repo/src/main.tsx"]);
    expect(unique.size).toBe(0);

    const colliding = disambiguateFilePaths([
      String.raw`C:\repo\apps\web\index.ts`,
      String.raw`C:\repo\apps\api\index.ts`,
      String.raw`C:\repo\README.md`
    ]);
    expect(colliding.get("C:/repo/apps/web/index.ts")).toBe("web");
    expect(colliding.get("C:/repo/apps/api/index.ts")).toBe("api");
    expect(colliding.has("C:/repo/README.md")).toBe(false);
  });

  it("keeps walking up when immediate parent folders also match", () => {
    const map = disambiguateFilePaths([
      "/repo/packages/core/src/index.ts",
      "/repo/packages/shared/src/index.ts"
    ]);
    expect(map.get("/repo/packages/core/src/index.ts")).toBe("core/src");
    expect(map.get("/repo/packages/shared/src/index.ts")).toBe("shared/src");
  });

  it("treats NFC and NFD spellings of the same filename as collisions", () => {
    const map = disambiguateFilePaths([
      "/repo/alpha/cafe\u0301.md",
      "/repo/beta/café.md"
    ]);
    expect(map.size).toBe(2);
    expect(map.get("/repo/alpha/cafe\u0301.md")).toBe("alpha");
    expect(map.get("/repo/beta/café.md")).toBe("beta");
  });

  it("formats filename, optional parent, and line/column location", () => {
    const parents = disambiguateFilePaths([
      String.raw`C:\repo\apps\web\index.ts`,
      String.raw`C:\repo\apps\api\index.ts`
    ]);
    expect(formatFileChipLabel({ path: String.raw`C:\repo\apps\web\index.ts`, line: 12 }, parents)).toBe("index.ts · web · L12");
    expect(formatFileChipLabel({ path: String.raw`C:\repo\apps\api\index.ts`, line: 4, column: 9 }, parents)).toBe("index.ts · api · L4:C9");
    expect(formatFileChipLabel({ path: String.raw`C:\repo\apps\api\index.ts`, line: 4, endLine: 8 }, parents)).toBe("index.ts · api · L4–8");
    expect(formatFileChipLabel({ path: String.raw`C:\Vault\🏰 Notes\Plan.md` })).toBe("Plan.md");
  });
});
