export const LAST_SELECTED_FOLDER_KEY = "quiver.lastSelectedFolder";

type FolderStorage = Pick<Storage, "getItem" | "setItem">;

export interface PickFolderDeps {
  selectFolder?: (defaultPath?: string, fallbackPath?: string) => Promise<string | null>;
  storage?: FolderStorage;
}

function lastSepIndex(value: string): number {
  return Math.max(value.lastIndexOf("\\"), value.lastIndexOf("/"));
}

function trimTrailingSeps(value: string): string {
  return value.replace(/[\\/]+$/, "");
}

export function parentDir(folderPath: string): string | undefined {
  const trimmed = folderPath.trim();
  if (!trimmed) return undefined;

  const driveMatch = /^([a-zA-Z]:)([\\/])(.*)$/.exec(trimmed);
  if (driveMatch) {
    const root = `${driveMatch[1]}${driveMatch[2]}`;
    const rest = trimTrailingSeps(driveMatch[3]!);
    if (!rest) return root;
    const sep = lastSepIndex(rest);
    return sep < 0 ? root : `${root}${rest.slice(0, sep)}`;
  }

  const uncMatch = /^(\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/.exec(trimmed);
  if (uncMatch) {
    const prefix = uncMatch[1]!;
    const sep = prefix === "\\\\" ? "\\" : "/";
    const shareRoot = `${prefix}${uncMatch[2]}${sep}${uncMatch[3]}`;
    const rest = trimTrailingSeps(uncMatch[4] ?? "");
    if (!rest) return shareRoot;
    const idx = lastSepIndex(rest);
    return idx < 0 ? shareRoot : `${shareRoot}${sep}${rest.slice(0, idx)}`;
  }

  if (trimmed.startsWith("/")) {
    const clean = trimmed.replace(/\/+$/, "");
    if (!clean) return "/";
    const idx = clean.lastIndexOf("/");
    return idx <= 0 ? "/" : clean.slice(0, idx);
  }

  const clean = trimTrailingSeps(trimmed);
  const idx = lastSepIndex(clean);
  return idx <= 0 ? undefined : clean.slice(0, idx);
}

export function joinFolderPath(base: string, subpath: string, platform?: NodeJS.Platform): string {
  const isWin = platform === "win32" || /^[a-zA-Z]:[\\/]|^\\\\/.test(base);
  if (!isWin) {
    const cleanSub = subpath.replace(/[\\/]+/g, "/").replace(/^\/+|\/+$/g, "");
    if (!cleanSub) return base;
    const trimmedBase = base.replace(/\/+$/, "");
    const rootPrefix = trimmedBase || (base.startsWith("/") ? "/" : "");
    if (!rootPrefix) return cleanSub;
    return rootPrefix.endsWith("/") ? `${rootPrefix}${cleanSub}` : `${rootPrefix}/${cleanSub}`;
  }
  const sep = base.includes("/") && !base.includes("\\") ? "/" : "\\";
  const cleanSub = subpath.replace(/[\\/]+/g, sep).replace(new RegExp(`^[${sep === "\\" ? "\\\\" : "/"}]+|[${sep === "\\" ? "\\\\" : "/"}]+$`, "g"), "");
  if (!cleanSub) return base;
  const trimmedBase = trimTrailingSeps(base);
  const rootPrefix = /^([a-zA-Z]:)$/.test(trimmedBase)
    ? `${trimmedBase}${sep}`
    : trimmedBase || (base.startsWith("/") ? "/" : "");
  if (!rootPrefix) return cleanSub;
  return rootPrefix.endsWith(sep) ? `${rootPrefix}${cleanSub}` : `${rootPrefix}${sep}${cleanSub}`;
}

function getStorage(override?: FolderStorage): FolderStorage | undefined {
  if (override) return override;
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export function readLastSelectedFolder(storage?: FolderStorage): string | undefined {
  const target = getStorage(storage);
  if (!target) return undefined;
  try {
    const value = target.getItem(LAST_SELECTED_FOLDER_KEY)?.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

export function writeLastSelectedFolder(folderPath: string, storage?: FolderStorage): void {
  const value = folderPath.trim();
  if (!value) return;
  const target = getStorage(storage);
  if (!target) return;
  try {
    target.setItem(LAST_SELECTED_FOLDER_KEY, value);
  } catch {
    // Storage failures should never break picking a folder.
  }
}

export async function pickFolder(preferredPath?: string, deps?: PickFolderDeps): Promise<string | null> {
  const preferred = preferredPath?.trim() || undefined;
  const remembered = readLastSelectedFolder(deps?.storage);
  const select = deps?.selectFolder ?? ((defaultPath?: string, fallbackPath?: string) => window.acpBridge.selectFolder(defaultPath, fallbackPath));
  const chosen = preferred && remembered && preferred !== remembered
    ? await select(preferred, remembered)
    : await select(preferred ?? remembered);
  if (chosen !== null) writeLastSelectedFolder(chosen, deps?.storage);
  return chosen;
}
