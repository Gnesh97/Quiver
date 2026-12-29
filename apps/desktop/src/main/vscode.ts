import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface ResolveVsCodeOptions {
  platform?: NodeJS.Platform;
  lookupCode?: () => string[];
}

function defaultLookup(): string[] {
  try {
    const whereExe = process.platform === "win32"
      ? path.join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32", "where.exe")
      : "where.exe";
    return execFileSync(whereExe, ["code"], { encoding: "utf8", windowsHide: true, shell: false })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function resolveVsCodeExecutable(opts: ResolveVsCodeOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return "code";

  const lookup = opts.lookupCode ?? defaultLookup;
  for (const candidate of lookup()) {
    if (candidate.toLowerCase().endsWith(".exe") && fs.existsSync(candidate)) return candidate;
    if (/\.(cmd|bat)$/i.test(candidate)) {
      const adjacentExe = path.resolve(path.dirname(candidate), "..", "Code.exe");
      if (fs.existsSync(adjacentExe)) return adjacentExe;
    }
  }
  if (process.env.LOCALAPPDATA) {
    const fallback = path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "Code.exe");
    if (fs.existsSync(fallback)) return fallback;
  }
  throw new Error("VS Code executable (Code.exe) not found on this machine");
}

export function openDirectoryInVsCode(targetPath: string): void {
  if (typeof targetPath !== "string") throw new Error("Invalid directory path");
  if (!path.isAbsolute(targetPath) || !fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
    throw new Error(`Invalid directory path: ${targetPath}`);
  }
  const exe = resolveVsCodeExecutable();
  const child = spawn(exe, [targetPath], {
    shell: false,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.once("error", (error) => {
    console.error("Failed to launch VS Code:", error);
  });
  child.unref();
}

export interface OpenFileInVsCodeOptions {
  line?: number;
  column?: number;
}

export function buildVsCodeFileArgs(filePath: string, opts?: OpenFileInVsCodeOptions): string[] {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) {
    throw new Error("Invalid file path");
  }
  const { line, column } = opts ?? {};
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) {
    throw new Error("Invalid line");
  }
  if (column !== undefined && (line === undefined || !Number.isSafeInteger(column) || column < 1)) {
    throw new Error("Invalid column");
  }
  if (line === undefined) return [filePath];
  return ["-g", column === undefined ? filePath + ":" + line : filePath + ":" + line + ":" + column];
}

export function openFileInVsCode(filePath: string, opts?: OpenFileInVsCodeOptions): Promise<void> {
  const args = buildVsCodeFileArgs(filePath, opts);
  if (!path.isAbsolute(filePath) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error("Invalid file path");
  }
  const exe = resolveVsCodeExecutable();
  return new Promise<void>((resolve, reject) => {
    const child = spawn(exe, args, {
      shell: false,
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });
    let settled = false;
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
    child.once("error", (error) => {
      console.error("Failed to launch VS Code:", error);
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}
