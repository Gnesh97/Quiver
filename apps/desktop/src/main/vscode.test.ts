import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildVsCodeFileArgs, openDirectoryInVsCode, openFileInVsCode, resolveVsCodeExecutable } from "./vscode.js";

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(),
  spawn: vi.fn()
}));

const tmpDirs: string[] = [];

function createTempDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-vscode-"));
  tmpDirs.push(root);
  return root;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    const resolved = path.resolve(dir);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("acp-vscode-")) {
      throw new Error(`Unexpected temporary directory: ${resolved}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe("resolveVsCodeExecutable", () => {
  it("resolves adjacent Code.exe from Windows bin\\code.cmd without shell", () => {
    const root = createTempDir();
    const exe = path.join(root, "Code.exe");
    const cmd = path.join(root, "bin", "code.cmd");
    fs.mkdirSync(path.dirname(cmd), { recursive: true });
    fs.writeFileSync(exe, "");
    fs.writeFileSync(cmd, "");

    expect(resolveVsCodeExecutable({ platform: "win32", lookupCode: () => [cmd] })).toBe(exe);
  });

  it("returns code directly on non-Windows platforms", () => {
    expect(resolveVsCodeExecutable({ platform: "darwin" })).toBe("code");
  });

  it("resolves the Windows LOCALAPPDATA fallback", () => {
    const root = createTempDir();
    vi.stubEnv("LOCALAPPDATA", root);
    const exe = path.join(root, "Programs", "Microsoft VS Code", "Code.exe");
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, "");

    expect(resolveVsCodeExecutable({ platform: "win32", lookupCode: () => [] })).toBe(exe);
  });

  it("throws if no Windows executable exists", () => {
    vi.stubEnv("LOCALAPPDATA", createTempDir());
    expect(() => resolveVsCodeExecutable({ platform: "win32", lookupCode: () => [] })).toThrow("Code.exe");
  });
});

describe("buildVsCodeFileArgs", () => {
  const file = "C:\\Notes\\a b.md";

  it("keeps the path and optional position in one argument", () => {
    expect(buildVsCodeFileArgs(file)).toEqual([file]);
    expect(buildVsCodeFileArgs(file, { line: 2 })).toEqual(["-g", file + ":2"]);
    expect(buildVsCodeFileArgs(file, { line: 2, column: 3 })).toEqual(["-g", file + ":2:3"]);
  });

  it("rejects invalid positions and paths", () => {
    for (const n of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => buildVsCodeFileArgs(file, { line: n })).toThrow();
      expect(() => buildVsCodeFileArgs(file, { line: 1, column: n })).toThrow();
    }
    expect(() => buildVsCodeFileArgs(file, { column: 1 })).toThrow();
    for (const invalid of ["", "a\0b"]) expect(() => buildVsCodeFileArgs(invalid)).toThrow();
  });
});

describe("openFileInVsCode", () => {
  it("launches a detached process with a single location argument and resolves on spawn", async () => {
    const root = createTempDir();
    const file = path.join(root, "a b.md");
    const exe = path.join(root, "Code.exe");
    fs.writeFileSync(file, "");
    fs.writeFileSync(exe, "");
    vi.mocked(execFileSync).mockReturnValue(exe);
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);

    const promise = openFileInVsCode(file, { line: 4, column: 2 });
    expect(spawn).toHaveBeenCalledWith(process.platform === "win32" ? exe : "code", ["-g", file + ":4:2"], {
      shell: false,
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });
    child.emit("spawn");
    await promise;
    expect(child.unref).toHaveBeenCalledOnce();
  });

  it("rejects and logs when launching fails", async () => {
    const root = createTempDir();
    const file = path.join(root, "a b.md");
    const exe = path.join(root, "Code.exe");
    fs.writeFileSync(file, "");
    fs.writeFileSync(exe, "");
    vi.mocked(execFileSync).mockReturnValue(exe);
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});

    const promise = openFileInVsCode(file, { line: 4, column: 2 });
    const error = new Error("Launch failed");
    child.emit("error", error);
    await expect(promise).rejects.toBe(error);
    expect(logError).toHaveBeenCalledWith("Failed to launch VS Code:", error);
  });

  it("rejects relative paths, missing files and directories before launch", () => {
    const root = createTempDir();
    for (const file of ["note.md", path.join(root, "missing"), root]) {
      expect(() => openFileInVsCode(file)).toThrow();
    }
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("openDirectoryInVsCode", () => {
  it("rejects a relative path", () => {
    expect(() => openDirectoryInVsCode(".")).toThrow("Invalid directory path");
  });

  it("rejects a missing absolute path", () => {
    expect(() => openDirectoryInVsCode(path.join(createTempDir(), "missing"))).toThrow("Invalid directory path");
  });

  it("rejects an existing file", () => {
    const file = path.join(createTempDir(), "file.txt");
    fs.writeFileSync(file, "");
    expect(() => openDirectoryInVsCode(file)).toThrow("Invalid directory path");
  });

  it("launches a detached process without a shell and handles launch errors", () => {
    const root = createTempDir();
    vi.stubEnv("LOCALAPPDATA", root);
    const exe = path.join(root, "Programs", "Microsoft VS Code", "Code.exe");
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, "");
    vi.mocked(execFileSync).mockImplementation(() => { throw new Error("code not on PATH"); });
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);

    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    openDirectoryInVsCode(root);
    expect(spawn).toHaveBeenCalledWith(process.platform === "win32" ? exe : "code", [root], {
      shell: false,
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });

    expect(child.unref).toHaveBeenCalledOnce();
    const error = new Error("Unable to launch VS Code");
    child.emit("error", error);
    expect(logError).toHaveBeenCalledWith("Failed to launch VS Code:", error);
  });
});
