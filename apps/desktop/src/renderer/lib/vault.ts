import type { VaultSyncRecord, VaultSyncStatus } from "@acp/shared";

function isWindowsStylePath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]|^(?:\\\\|\/\/)/.test(value);
}

function normalizePath(path: string, windows: boolean): string {
  const normalized = windows ? path.replace(/\\/g, "/") : path;
  if (/^(?:[a-zA-Z]:)?\/+$/.test(normalized)) return normalized.replace(/\/+$/, "/");
  return normalized.replace(/\/+$/, "");
}

export function relativeSubpathInsideVault(
  vaultRoot: string,
  chosenPath: string
): { ok: true; subpath: string } | { ok: false; error: string } {
  const outside = { ok: false, error: "Choose a folder inside the configured vault." } as const;
  if (!vaultRoot || !chosenPath) return outside;

  const windows = isWindowsStylePath(vaultRoot);
  if (!windows && chosenPath.includes("\\")) {
    return { ok: false, error: "Folder names containing backslashes are not supported." };
  }
  const root = normalizePath(vaultRoot, windows);
  const chosen = normalizePath(chosenPath, windows);
  const prefix = root.endsWith("/") ? root : root + "/";
  const matches = (a: string, b: string) => windows ? a.toLowerCase() === b.toLowerCase() : a === b;

  if (matches(chosen, root)) {
    return { ok: false, error: "Choose a folder inside your vault, not the vault root itself." };
  }
  if (!matches(chosen.slice(0, prefix.length), prefix)) return outside;

  const subpath = chosen.slice(prefix.length);
  if (subpath !== subpath.trim()) {
    return { ok: false, error: "Rename the folder to remove leading or trailing spaces." };
  }
  const segments = subpath.split("/");
  if (segments.includes("..")) {
    return { ok: false, error: "Choose a valid folder inside the vault." };
  }
  if (segments.some((segment) => !segment || segment === "." || /^\.(git|obsidian|trash)$/i.test(segment))) {
    return { ok: false, error: "Protected folders cannot be used here." };
  }
  return { ok: true, subpath };
}

export function addSharedVaultFolder(
  current: string[],
  vaultRoot: string,
  chosenPath: string
): { ok: true; next: string[] } | { ok: false; error: string } {
  const result = relativeSubpathInsideVault(vaultRoot, chosenPath);
  if (!result.ok) return result;

  const key = result.subpath.toLowerCase();
  if (current.some((entry) => entry.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === key)) {
    return { ok: false, error: "That folder is already added." };
  }
  if (current.length >= 16) {
    return { ok: false, error: "You can add up to 16 shared folders." };
  }
  return { ok: true, next: [...current, result.subpath] };
}

export function removeSharedVaultFolder(current: string[], target: string): string[] {
  return current.filter((entry) => entry !== target);
}

function newestFirst(a: VaultSyncRecord, b: VaultSyncRecord): number {
  return b.createdAt.localeCompare(a.createdAt);
}

export function upsertVaultSync(list: VaultSyncRecord[], next: VaultSyncRecord): VaultSyncRecord[] {
  const existing = list.find((sync) => sync.id === next.id);
  if (existing && existing.updatedAt > next.updatedAt) return list;

  const updated = existing
    ? list.map((sync) => sync.id === next.id ? next : sync)
    : [...list, next];
  return updated.toSorted(newestFirst);
}

const labels = {
  running: { label: "Drafting notes", tone: "working" },
  pending_review: { label: "Ready to review", tone: "attention" },
  applying: { label: "Saving notes", tone: "working" },
  applied: { label: "Saved", tone: "ready" },
  undoing: { label: "Undoing", tone: "working" },
  undone: { label: "Undone", tone: "neutral" },
  discarded: { label: "Discarded", tone: "neutral" },
  failed: { label: "Failed", tone: "failed" }
} as const;

export function vaultSyncStatusLabel(status: VaultSyncStatus): {
  label: string;
  tone: "working" | "attention" | "ready" | "failed" | "neutral";
} {
  return { ...labels[status] };
}

export function pickDisplayedVaultSync(syncs: VaultSyncRecord[], taskId: string | null): VaultSyncRecord | null {
  const ordered = syncs.toSorted(newestFirst);
  const active = ordered.find(({ status }) => status === "running" || status === "applying" || status === "undoing");
  const review = ordered.find(({ status }) => status === "pending_review");
  const taskResult = ordered.find((sync) =>
    taskId !== null && sync.taskId === taskId &&
    (sync.status === "applied" || sync.status === "undone" || sync.status === "failed")
  );
  const latestUndone = ordered[0]?.status === "undone" ? ordered[0] : null;
  const undoable = ordered.find(canUndoVaultSync);
  return active ?? review ?? taskResult ?? latestUndone ?? undoable ?? ordered.find((sync) => sync.status === "applied") ?? null;
}

export function canUndoVaultSync(sync: VaultSyncRecord): boolean {
  return sync.status === "applied" && sync.edits.length > 0;
}

export function previousUndoableVaultSync(syncs: VaultSyncRecord[], displayedId: string | null): VaultSyncRecord | null {
  return syncs.toSorted(newestFirst).find((sync) => sync.id !== displayedId && canUndoVaultSync(sync)) ?? null;
}
