import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveDialogDefaultPath } from "./dialog-path.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "quiver-dialog-path-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveDialogDefaultPath", () => {
  it("returns an existing directory directly, including Unicode and emoji names", () => {
    const base = makeTempDir();
    const emojiDir = path.join(base, "🏰 300-Projects", "my-app");
    fs.mkdirSync(emojiDir, { recursive: true });

    expect(resolveDialogDefaultPath(emojiDir)).toBe(path.normalize(emojiDir));
  });

  it("returns the parent directory when given an existing file path", () => {
    const base = makeTempDir();
    const file = path.join(base, "note.md");
    fs.writeFileSync(file, "hello", "utf8");

    expect(resolveDialogDefaultPath(file)).toBe(path.normalize(base));
  });

  it("walks up to the nearest existing ancestor when nested subfolders were deleted", () => {
    const base = makeTempDir();
    const existing = path.join(base, "existing");
    fs.mkdirSync(existing, { recursive: true });
    const missing = path.join(existing, "deleted-a", "deleted-b");

    expect(resolveDialogDefaultPath(missing)).toBe(path.normalize(existing));
  });

  it("returns an explicitly requested filesystem root directly", () => {
    const root = path.parse(makeTempDir()).root;

    expect(resolveDialogDefaultPath(root)).toBe(path.normalize(root));
  });

  it("falls back when requested is empty, whitespace, relative, NUL-containing, or non-string", () => {
    const fallback = makeTempDir();

    expect(resolveDialogDefaultPath("", fallback)).toBe(path.normalize(fallback));
    expect(resolveDialogDefaultPath("   ", fallback)).toBe(path.normalize(fallback));
    expect(resolveDialogDefaultPath("relative/dir", fallback)).toBe(path.normalize(fallback));
    expect(resolveDialogDefaultPath(`${fallback}\0bad`, fallback)).toBe(path.normalize(fallback));
    expect(resolveDialogDefaultPath(123, fallback)).toBe(path.normalize(fallback));
    expect(resolveDialogDefaultPath(undefined, fallback)).toBe(path.normalize(fallback));
  });

  it("falls back instead of returning filesystem root for a nonexistent top-level absolute path", () => {
    const fallback = makeTempDir();
    const root = path.parse(fallback).root;
    const nonexistentTopLevel = path.join(root, `quiver-definitely-missing-${Date.now()}`);

    expect(resolveDialogDefaultPath(nonexistentTopLevel, fallback)).toBe(path.normalize(fallback));
    expect(resolveDialogDefaultPath(nonexistentTopLevel)).toBeUndefined();
  });

  it("returns undefined when both requested and fallback are invalid or nonexistent", () => {
    const root = path.parse(makeTempDir()).root;
    const missingA = path.join(root, `quiver-missing-a-${Date.now()}`);
    const missingB = path.join(root, `quiver-missing-b-${Date.now()}`);

    expect(resolveDialogDefaultPath(missingA, missingB)).toBeUndefined();
    expect(resolveDialogDefaultPath("", "   ")).toBeUndefined();
    expect(resolveDialogDefaultPath()).toBeUndefined();
  });

  it("normalizes trailing separators and parent segments", () => {
    const base = makeTempDir();
    const target = path.join(base, "Projects", "app");
    fs.mkdirSync(target, { recursive: true });
    const raw = `${path.join(base, "Projects", "other", "..", "app")}${path.sep}`;

    expect(resolveDialogDefaultPath(raw)).toBe(path.normalize(target));
  });

  it("prefers in-memory fallback over persisted fallback, and uses persisted fallback when both earlier paths fail", () => {
    const inMemory = makeTempDir("quiver-mem-");
    const persisted = makeTempDir("quiver-persisted-");
    const root = path.parse(inMemory).root;
    const missingReq = path.join(root, `quiver-missing-req-${Date.now()}`);
    const missingMem = path.join(root, `quiver-missing-mem-${Date.now()}`);

    expect(resolveDialogDefaultPath(missingReq, inMemory, persisted)).toBe(path.normalize(inMemory));
    expect(resolveDialogDefaultPath(missingReq, missingMem, persisted)).toBe(path.normalize(persisted));
    expect(resolveDialogDefaultPath(missingReq, undefined, persisted)).toBe(path.normalize(persisted));
  });
});
