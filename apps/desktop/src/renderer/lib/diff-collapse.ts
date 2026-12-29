import type { ChangedFileKind } from "./changed-file-kind";

export function areAllDiffFilesCollapsed(
  fileKeys: ReadonlyArray<string>,
  collapsedFileKeys: ReadonlySet<string>,
): boolean {
  return fileKeys.length > 0 && fileKeys.every((key) => collapsedFileKeys.has(key));
}

export function toggleAllDiffFiles(
  fileKeys: ReadonlyArray<string>,
  collapsedFileKeys: ReadonlySet<string>,
): ReadonlySet<string> {
  const collapse = !areAllDiffFilesCollapsed(fileKeys, collapsedFileKeys);
  const next = new Set(collapsedFileKeys);
  for (const key of fileKeys) {
    if (collapse) next.add(key);
    else next.delete(key);
  }
  return next;
}

export function withNewFilesFolded(
  stored: ReadonlySet<string> | undefined,
  known: ReadonlySet<string> | undefined,
  defaults: ReadonlySet<string>,
): ReadonlySet<string> {
  if (stored === undefined) return defaults;
  const added = [...defaults].filter((key) => !known?.has(key));
  return added.length === 0 ? stored : new Set([...stored, ...added]);
}

type FileChange = {
  path: string;
  kind: ChangedFileKind;
  additions: number;
  deletions: number;
};

export function autoCollapsedReason(file: FileChange): "generated" | "large" | null {
  if (file.kind === "generated" || /\.snap$/i.test(file.path)) return "generated";
  return file.additions + file.deletions >= 1000 ? "large" : null;
}

export function defaultCollapsedKeys(
  files: ReadonlyArray<FileChange & { key: string }>,
): Set<string> {
  return new Set(files.filter((file) => autoCollapsedReason(file) !== null).map((file) => file.key));
}
