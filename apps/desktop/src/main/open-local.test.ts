import { describe, expect, it } from "vitest";
import { buildObsidianOpenUrl, isPathWithinRoot, resolveAllowedLocalFile } from "./open-local.js";

describe("isPathWithinRoot", () => {
  it("compares Windows drives and segments case-insensitively", () => {
    const root = "C:\\Vault";
    expect(isPathWithinRoot("c:\\VAULT\\Note.md", root, "win32")).toBe(true);
    expect(isPathWithinRoot("C:\\Vault-Evil\\note.md", root, "win32")).toBe(false);
    expect(isPathWithinRoot("D:\\Vault\\note.md", root, "win32")).toBe(false);
    expect(isPathWithinRoot("C:\\Vault\\..\\note.md", root, "win32")).toBe(false);
  });

  it("checks POSIX component boundaries and case", () => {
    expect(isPathWithinRoot("/vault", "/vault", "linux")).toBe(true);
    expect(isPathWithinRoot("/vault/..note", "/vault", "linux")).toBe(true);
    expect(isPathWithinRoot("/vault-evil/note", "/vault", "linux")).toBe(false);
    expect(isPathWithinRoot("/Vault/note", "/vault", "linux")).toBe(false);
  });
});

describe("resolveAllowedLocalFile", () => {
  const deps = { platform: "linux" as const, realpath: (p: string) => p, isFile: () => true };

  it("rejects invalid paths and non-files", () => {
    for (const target of [null, "", "note.md", "/vault/a\0b"]) {
      expect(() => resolveAllowedLocalFile(target, ["/vault"], deps)).toThrow();
    }
    expect(() => resolveAllowedLocalFile("/vault", ["/vault"], { ...deps, isFile: () => false })).toThrow();
  });

  it("rejects a symlink escaping the root", () => {
    const realpath = (p: string) => p === "/vault/link" ? "/outside/note.md" : p;
    expect(() => resolveAllowedLocalFile("/vault/link", ["/vault"], { ...deps, realpath }))
      .toThrow("File is outside allowed folders");
  });

  it("skips empty and missing roots and returns the canonical target", () => {
    const realpath = (p: string) => {
      if (p === "/missing") throw new Error("Missing");
      return p.replace("/alias", "/vault");
    };
    expect(resolveAllowedLocalFile("/alias/note.md", ["", "/missing", "/alias"], { ...deps, realpath }))
      .toBe("/vault/note.md");
    expect(() => resolveAllowedLocalFile("/missing", ["/vault"], { ...deps, realpath })).toThrow("Missing");
  });
});

describe("buildObsidianOpenUrl", () => {
  it("round-trips Unicode, emoji, spaces and reserved characters", () => {
    const file = "C:\\Çalışma 📚\\not #1 & %?.md";
    const prefix = "obsidian://open?path=";
    const url = buildObsidianOpenUrl(file);
    expect(url.startsWith(prefix)).toBe(true);
    expect(decodeURIComponent(url.slice(prefix.length))).toBe(file);
    expect(url).toBe(prefix + encodeURIComponent(file));
  });

  it("rejects empty and NUL-containing paths", () => {
    for (const file of ["", "a\0b"]) expect(() => buildObsidianOpenUrl(file)).toThrow();
  });
});
