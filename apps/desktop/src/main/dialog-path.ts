import fs from "node:fs";
import path from "node:path";

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function findExistingDir(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0") || !path.isAbsolute(trimmed)) return undefined;

  const normalized = path.resolve(trimmed);
  try {
    const stat = fs.statSync(normalized);
    if (stat.isDirectory()) return normalized;
    const parent = path.dirname(normalized);
    return isDirectory(parent) ? parent : undefined;
  } catch {
    let current = normalized;
    while (true) {
      const parent = path.dirname(current);
      // Do not collapse a nonexistent top-level path down to the filesystem root
      // so a valid fallback folder can still be used.
      if (parent === current || path.dirname(parent) === parent) return undefined;
      if (isDirectory(parent)) return parent;
      current = parent;
    }
  }
}

export function resolveDialogDefaultPath(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    const resolved = findExistingDir(candidate);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}
