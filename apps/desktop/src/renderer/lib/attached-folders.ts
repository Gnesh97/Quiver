import type { AttachedFolder, AttachedFolderAccess, AttachedFolderInput } from "@acp/shared";

export function attachedFoldersBadgeText(folders: readonly AttachedFolder[]): string | null {
  if (folders.length === 0) return null;
  return folders.length === 1 ? "1 folder attached" : `${folders.length} folders attached`;
}

export function attachedFoldersTooltip(folders: readonly AttachedFolder[]): string {
  return folders.map((f) =>
    `${f.label} (${f.access === "read-write" ? "Read & write" : "Read-only"}) — ${f.path}`
  ).join("\n");
}

export function defaultFolderLabel(folderPath: string): string {
  return folderPath.split(/[\\/]/).filter(Boolean).at(-1)?.slice(0, 80) ?? "Folder";
}

export function toAttachedFolderInputs(folders: readonly AttachedFolder[]): AttachedFolderInput[] {
  return folders.map((f) => ({ path: f.path, label: f.label, access: f.access }));
}

export function withAddedFolder(folders: readonly AttachedFolder[], folderPath: string): AttachedFolderInput[] {
  return [
    ...toAttachedFolderInputs(folders),
    { path: folderPath, label: defaultFolderLabel(folderPath), access: "read-only" }
  ];
}

export function withUpdatedFolder(
  folders: readonly AttachedFolder[],
  id: string,
  patch: { label?: string; access?: AttachedFolderAccess }
): AttachedFolderInput[] {
  return folders.map((folder) => ({
    path: folder.path,
    label: folder.id === id ? patch.label?.trim() || folder.label : folder.label,
    access: folder.id === id ? patch.access ?? folder.access : folder.access
  }));
}

export function withRemovedFolder(folders: readonly AttachedFolder[], id: string): AttachedFolderInput[] {
  return toAttachedFolderInputs(folders.filter((folder) => folder.id !== id));
}

export function applyDraftLabels(
  folders: readonly AttachedFolder[],
  drafts: Readonly<Record<string, string>>
): AttachedFolder[] {
  return folders.map((folder) => {
    const draft = drafts[folder.id];
    if (draft === undefined) return folder;
    const trimmed = draft.trim();
    return trimmed ? { ...folder, label: trimmed } : folder;
  });
}

export function shouldApplyPickerResult(
  openedWorkspaceId: string,
  currentWorkspaceId: string,
  mounted: boolean
): boolean {
  return mounted && openedWorkspaceId === currentWorkspaceId;
}
