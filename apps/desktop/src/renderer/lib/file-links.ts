export interface FileLocation {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
  readonly endLine?: number;
}

const LINE_SUFFIX_RE = /:(\d+)(?::(\d+)|-(\d+))?$/;
const LINE_HASH_RE = /#L(\d+)(?:-L?(\d+))?$/i;

export function isWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

export function isAbsoluteFilePath(value: string): boolean {
  return isWindowsPath(value) || (value.startsWith("/") && !value.startsWith("//"));
}

function normalizeSlashes(value: string): string {
  return value.startsWith("/") && !value.startsWith("//")
    ? value
    : value.replaceAll("\\", "/");
}

export function baseFileName(filePath: string): string {
  const cleaned = normalizeSlashes(filePath).replace(/\/+$/, "");
  const slash = cleaned.lastIndexOf("/");
  const name = slash === -1 ? cleaned : cleaned.slice(slash + 1);
  return name.normalize("NFC");
}

export function parseFileLocation(raw: string): FileLocation {
  const suffix = LINE_SUFFIX_RE.exec(raw);
  if (suffix) {
    const path = raw.slice(0, suffix.index);
    const line = Number(suffix[1]);
    const column = suffix[2] !== undefined ? Number(suffix[2]) : undefined;
    const endLine = suffix[3] !== undefined ? Number(suffix[3]) : undefined;
    return {
      path,
      ...(line > 0 ? { line } : {}),
      ...(line > 0 && column !== undefined && column > 0 ? { column } : {}),
      ...(line > 0 && endLine !== undefined && endLine > line ? { endLine } : {})
    };
  }

  const hash = LINE_HASH_RE.exec(raw);
  if (hash) {
    const path = raw.slice(0, hash.index);
    const line = Number(hash[1]);
    const endLine = hash[2] !== undefined ? Number(hash[2]) : undefined;
    return {
      path,
      ...(line > 0 ? { line } : {}),
      ...(line > 0 && endLine !== undefined && endLine > line ? { endLine } : {})
    };
  }

  return { path: raw };
}

export function disambiguateFilePaths(paths: readonly string[]): Map<string, string> {
  const byName = new Map<string, Set<string>>();
  for (const raw of paths) {
    const name = baseFileName(raw);
    if (!name) continue;
    const key = normalizeSlashes(raw);
    let bucket = byName.get(name);
    if (!bucket) {
      bucket = new Set();
      byName.set(name, bucket);
    }
    bucket.add(key);
  }

  const result = new Map<string, string>();
  for (const bucket of byName.values()) {
    if (bucket.size < 2) continue;
    const items = [...bucket].map((key) => ({
      key,
      dirs: key.normalize("NFC").split("/").filter(Boolean).slice(0, -1)
    }));
    const counts = new Map<string, number>();
    for (const { dirs } of items) {
      for (let len = 1; len <= dirs.length; len += 1) {
        const tail = dirs.slice(-len).join("/");
        counts.set(tail, (counts.get(tail) ?? 0) + 1);
      }
    }
    for (const { key, dirs } of items) {
      if (dirs.length === 0) continue;
      for (let len = 1; len <= dirs.length; len += 1) {
        const tail = dirs.slice(-len).join("/");
        if (counts.get(tail) === 1 || len === dirs.length) {
          result.set(key, tail);
          break;
        }
      }
    }
  }
  return result;
}

export function formatFileChipLabel(
  loc: FileLocation,
  parents?: ReadonlyMap<string, string>
): string {
  const parts = [baseFileName(loc.path)];
  const parent = parents?.get(normalizeSlashes(loc.path));
  if (parent) parts.push(parent);
  if (loc.line) {
    if (loc.endLine) parts.push(`L${loc.line}–${loc.endLine}`);
    else if (loc.column) parts.push(`L${loc.line}:C${loc.column}`);
    else parts.push(`L${loc.line}`);
  }
  return parts.join(" · ").normalize("NFC");
}
