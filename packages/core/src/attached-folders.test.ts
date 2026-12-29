import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpProjectConfigSchema } from "@acp/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectAttachedDeniedPaths,
  fitAttachedFoldersForArgv,
  formatAttachedFoldersPrompt,
  MAX_ATTACHED_DIR_CHARS,
  resolveActiveAttachedFolders,
  validateAttachedFolder,
  validateAttachedFolders,
  type AttachedFolderPolicyOptions
} from "./index.js";

function expectCode(run: () => unknown, code: string) {
  expect(run).toThrow(expect.objectContaining({ code }));
}

describe("attached folders", () => {
  let root: string;
  let docs: string;
  let opts: AttachedFolderPolicyOptions;

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "attached-")));
    docs = path.join(root, "docs");
    opts = {
      workspaceRoot: path.join(root, "projects", "repo"),
      dataDir: path.join(root, "data"),
      configDir: path.join(root, "config"),
      homeDir: path.join(root, "home")
    };
    fs.mkdirSync(docs);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("resolves the directory and defaults access and label", () => {
    expect(validateAttachedFolder(docs, opts)).toEqual({ realPath: docs, defaultLabel: "docs" });
    const input = { path: docs, access: "read-only" as const };
    expect(validateAttachedFolders([input], opts)).toEqual([
      { id: expect.any(String), path: docs, label: "docs", access: "read-only" }
    ]);
    expect(validateAttachedFolders([{ ...input, label: " Notes " }], opts)[0]?.label).toBe("Notes");
  });

  it("rejects empty, NUL, missing and file paths", () => {
    const file = path.join(docs, "file");
    fs.writeFileSync(file, "");
    for (const candidate of ["", docs + "\0", path.join(root, "missing"), file]) {
      expectCode(() => validateAttachedFolder(candidate, opts), "BAD_REQUEST");
    }
  });

  it("blocks roots, home secrets and overlaps with protected directories", () => {
    const home = opts.homeDir!;
    const secrets = [".ssh", ".gnupg", ".aws", ".claude", ".codex"].map(name => path.join(home, name));
    const protectedDirs = [opts.workspaceRoot, opts.dataDir, opts.configDir!];
    for (const candidate of [
      path.parse(root).root, home, ...secrets, ...protectedDirs,
      ...protectedDirs.map(dir => path.dirname(dir)),
      ...[...protectedDirs, ...secrets].map(dir => path.join(dir, "nested"))
    ]) {
      if (candidate !== path.parse(root).root) fs.mkdirSync(candidate, { recursive: true });
      expectCode(() => validateAttachedFolder(candidate, opts), "FORBIDDEN");
    }
    const alias = path.join(root, "alias");
    fs.symlinkSync(opts.workspaceRoot, alias, "junction");
    expectCode(() => validateAttachedFolder(alias, opts), "FORBIDDEN");
  });

  it("blocks the target of a linked .ssh directory", () => {
    fs.mkdirSync(opts.homeDir!);
    const ssh = path.join(opts.homeDir!, ".ssh");
    fs.symlinkSync(docs, ssh, process.platform === "win32" ? "junction" : "dir");
    expectCode(() => validateAttachedFolder(docs, opts), "FORBIDDEN");
    expectCode(() => validateAttachedFolder(ssh, opts), "FORBIDDEN");
  });

  it("fits the exact argv budget and skips overflow", () => {
    const folder = { id: "1", path: "a".repeat(1000), label: "Docs", access: "read-only" as const };
    const fitted = [
      folder, { ...folder, id: "2" }, { ...folder, id: "3" },
      { ...folder, id: "4", path: "b".repeat(948) }
    ];
    const overflow = { ...folder, id: "5" };
    expect(MAX_ATTACHED_DIR_CHARS).toBe(4000);
    expect(fitAttachedFoldersForArgv([...fitted, overflow])).toEqual({
      fitted, skipped: [overflow], argvCost: MAX_ATTACHED_DIR_CHARS
    });
    expect(fitAttachedFoldersForArgv([folder, overflow], 1020)).toEqual({
      fitted: [folder], skipped: [overflow], argvCost: 1013
    });
  });

  it("skips deleted, duplicate and overlapping rows with warnings", () => {
    const [folder] = validateAttachedFolders([{ path: docs, access: "read-write" }], opts);
    const child = path.join(docs, "api");
    fs.mkdirSync(child);
    const removed = path.join(root, "removed");
    fs.mkdirSync(removed);
    const [deleted] = validateAttachedFolders([{ path: removed, access: "read-only" }], opts);
    fs.rmdirSync(removed);
    const replaced = path.join(root, "replaced");
    const target = path.join(root, "new-target");
    fs.mkdirSync(replaced);
    fs.mkdirSync(target);
    const [saved] = validateAttachedFolders([{ path: replaced, access: "read-write" }], opts);
    fs.rmdirSync(replaced);
    fs.symlinkSync(target, replaced, process.platform === "win32" ? "junction" : "dir");
    const result = resolveActiveAttachedFolders([deleted!, saved!, folder!, folder!, { ...folder!, path: child }], opts);
    expect(result.active).toEqual([folder]);
    expect(result.warnings).toHaveLength(4);
    expect(result.warnings[0]).toMatch(/^Skipped attached folder "removed": .+/);
    expect(result.warnings[1]).toMatch(/Target path changed/);
  });

  it("adds metadata and nested secrets once, respecting scan depth and fail-closed globs", () => {
    const folder = { id: "1", path: docs, label: "Docs", access: "read-only" as const };
    const denied = [
      ".obsidian", ".obsidian/**", ".trash", ".trash/**", ".git", ".git/**",
      ".env", "**/.env", ".env.*", "**/.env.*", "*.pem", "**/*.pem", "*.key", "**/*.key", ".env.local", "a/b/id.key"
    ];
    for (const name of [".env", ".env.example", ".env.local", "a/b/id.key", "a/b/c/.env", "node_modules/.env", ".venv/.env", "dist/.env"]) {
      const file = path.join(docs, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
    }
    const result = collectAttachedDeniedPaths([folder, folder], null);
    expect(result.sort()).toEqual(denied.map(name => path.join(docs, name)).sort());
    expect(result).not.toContain(path.join(docs, ".env.example"));
  });

  it("normalizes custom patterns, anchors root rules and skips negations", () => {
    const [folder] = validateAttachedFolders([{ path: docs, access: "read-only" }], opts);
    const config = AcpProjectConfigSchema.parse({
      version: 1, env: { denyPaths: ["/private/", "/only.txt", "././keys\\*.secret", "!public.txt"] }
    });
    const denied = collectAttachedDeniedPaths([folder!], config);
    expect(denied).toEqual(expect.arrayContaining(
      ["private", "private/**", "only.txt", "keys/*.secret", "**/keys/*.secret"].map(name => path.join(docs, name))
    ));
    for (const name of ["**/private", "only.txt/**", "!public.txt", "**/!public.txt"]) {
      expect(denied).not.toContain(path.join(docs, name));
    }
  });

  it("denies an unreadable directory and its descendants", () => {
    const [folder] = validateAttachedFolders([{ path: docs, access: "read-only" }], opts);
    const blocked = path.join(docs, "blocked");
    fs.mkdirSync(blocked);
    const open = fs.opendirSync;
    const spy = vi.spyOn(fs, "opendirSync").mockImplementation((dir, options) => {
      if (dir === blocked) throw new Error("EACCES");
      return open(dir, options);
    });
    try {
      expect(collectAttachedDeniedPaths([folder!], null)).toEqual(
        expect.arrayContaining([blocked, path.join(blocked, "**")])
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("limits secret scanning to 500 entries per folder", () => {
    const folder = { id: "1", path: docs, label: "Docs", access: "read-only" as const };
    for (let i = 0; i < 501; i++) fs.writeFileSync(path.join(docs, i + ".key"), "");
    const denied = collectAttachedDeniedPaths([folder], null);
    expect(denied.filter(file => file.endsWith(".key") && !file.includes("*"))).toHaveLength(500);
  });

  it("formats the effective access and omits empty sections", () => {
    const folder = { id: "1", path: docs, label: "Docs", access: "read-write" as const };
    expect(formatAttachedFoldersPrompt([], true)).toBe("");
    expect(formatAttachedFoldersPrompt([folder], false)).toContain("- Docs (read-write): " + docs);
    expect(formatAttachedFoldersPrompt([folder], true)).toBe([
      "# Attached Folders", "- Docs (read-only): " + docs,
      "Do not read or edit .git, .obsidian, .trash, or protected secret files inside attached folders."
    ].join("\n"));
  });
});

describe("Windows attached folder policy", () => {
  const opts: AttachedFolderPolicyOptions = {
    platform: "win32", homeDir: "C:\\Users\\me", workspaceRoot: "D:\\repo", dataDir: "D:\\data",
    env: { SystemRoot: "C:\\CustomOS", WINDIR: "D:\\OS", ProgramFiles: "D:\\Apps", "ProgramFiles(x86)": "D:\\Apps32" }
  };

  beforeEach(() => {
    vi.spyOn(fs, "statSync").mockReturnValue({ isDirectory: () => true } as fs.Stats);
    vi.spyOn(fs.realpathSync, "native").mockImplementation(value => String(value));
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([
    "C:\\", "\\\\server\\share", "C:\\Windows", "c:\\WINDOWS\\System32",
    "C:\\Program Files", "C:\\Program Files (x86)\\App", "C:\\CustomOS\\bin",
    "D:\\OS", "D:\\Apps", "D:\\Apps32", "D:\\REPO\\src"
  ])("blocks %s", candidate => {
    expectCode(() => validateAttachedFolder(candidate, opts), "FORBIDDEN");
  });

  it("blocks both the configured system directory and its junction target", () => {
    vi.mocked(fs.realpathSync.native).mockImplementation(value =>
      value === opts.env!.WINDIR ? "D:\\real-os" : String(value)
    );
    for (const candidate of ["D:\\OS", "D:\\real-os\\bin"]) {
      expectCode(() => validateAttachedFolder(candidate, opts), "FORBIDDEN");
    }
  });

  it("rejects a short input whose canonical path exceeds 1000 characters", () => {
    const canonical = "D:\\" + "a".repeat(998);
    vi.mocked(fs.realpathSync.native).mockImplementation(value =>
      value === "D:\\docs" ? canonical : String(value)
    );
    expect(() => validateAttachedFolders([{ path: "D:\\docs", access: "read-only" }], opts)).toThrow(
      expect.objectContaining({
        code: "BAD_REQUEST", message: "Canonical folder path exceeds the allowed length or is invalid."
      })
    );
  });

  it("distinguishes case on POSIX", () => {
    const folders = ["/docs", "/Docs/api"].map(path => ({ path, access: "read-only" as const }));
    const posix = { platform: "linux" as const, workspaceRoot: "/repo", dataDir: "/data", homeDir: "/home/me" };
    expect(validateAttachedFolders(folders, posix)).toHaveLength(2);
  });

  it.each(["d:\\DOCS", "d:\\docs\\api"])("rejects case-insensitive overlap with %s in either order", candidate => {
    const folders = ["D:\\docs", candidate].map(path => ({ path, access: "read-only" as const }));
    expectCode(() => validateAttachedFolders(folders, opts), "BAD_REQUEST");
    expectCode(() => validateAttachedFolders([...folders].reverse(), opts), "BAD_REQUEST");
  });
});
