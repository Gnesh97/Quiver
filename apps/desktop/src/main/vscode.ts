import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface ResolveVsCodeOptions {
  platform?: NodeJS.Platform;
  lookupCode?: () => string[];
}

function defaultLookup(): string[] {
  try {
    return execFileSync("where.exe", ["code"], { encoding: "utf8", windowsHide: true, shell: false })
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
