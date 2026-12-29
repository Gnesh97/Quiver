import type { AttachedFolder } from "@acp/shared";
import { describe, expect, it } from "vitest";
import {
  applyDraftLabels,
  attachedFoldersBadgeText,
  attachedFoldersTooltip,
  defaultFolderLabel,
  shouldApplyPickerResult,
  toAttachedFolderInputs,
  withAddedFolder,
  withRemovedFolder,
  withUpdatedFolder
} from "./attached-folders";

const docs: AttachedFolder = { id: "a", path: "D:\\Docs", label: "Docs", access: "read-only" };
const notes: AttachedFolder = { id: "b", path: "/home/notes", label: "Notes", access: "read-write" };
const folders = [docs, notes] as const;
const docsInput = { path: docs.path, label: docs.label, access: docs.access };
const notesInput = { path: notes.path, label: notes.label, access: notes.access };

describe("attached folders", () => {
  it("shows the folder count only when folders are attached", () => {
    expect(attachedFoldersBadgeText([])).toBeNull();
    expect(attachedFoldersBadgeText([docs])).toBe("1 folder attached");
    expect(attachedFoldersBadgeText(folders)).toBe("2 folders attached");
  });

  it("lists each folder's access and path on its own line", () => {
    expect(attachedFoldersTooltip(folders)).toBe(
      "Docs (Read-only) — D:\\Docs\nNotes (Read & write) — /home/notes"
    );
  });

  it.each([
    ["C:\\work\\Reports\\", "Reports"],
    ["/home/user/project", "project"],
    ["/home/文書📚///", "文書📚"],
    ["", "Folder"],
    ["/", "Folder"],
    ["a".repeat(81), "a".repeat(80)]
  ])("uses the last folder name in %s", (path, label) => {
    expect(defaultFolderLabel(path)).toBe(label);
  });

  it("omits IDs from the inputs", () => {
    expect(toAttachedFolderInputs(folders)).toEqual([docsInput, notesInput]);
  });

  it("appends a read-only folder with a default label", () => {
    expect(withAddedFolder(folders, "/work/images/")).toEqual([
      docsInput, notesInput, { path: "/work/images/", label: "images", access: "read-only" }
    ]);
  });

  it("trims the new label and preserves access", () => {
    expect(withUpdatedFolder(folders, "b", { label: "  Ideas  " })).toEqual([
      docsInput, { ...notesInput, label: "Ideas" }
    ]);
  });

  it("keeps the label when blank and changes access", () => {
    expect(withUpdatedFolder(folders, "a", { label: "  ", access: "read-write" })).toEqual([
      { ...docsInput, access: "read-write" }, notesInput
    ]);
  });

  it("removes only the matching folder", () => {
    expect(withRemovedFolder(folders, "a")).toEqual([notesInput]);
  });

  it("preserves pending draft labels across another row's access toggle or removal", () => {
    const drafted = applyDraftLabels(folders, { a: "  Project docs  " });
    expect(withUpdatedFolder(drafted, "b", { access: "read-only" })).toEqual([
      { ...docsInput, label: "Project docs" }, { ...notesInput, access: "read-only" }
    ]);
    expect(withRemovedFolder(drafted, "b")).toEqual([{ ...docsInput, label: "Project docs" }]);
    expect(applyDraftLabels(folders, { a: "   " })).toEqual([docs, notes]);
  });

  it("discards folder picker results after unmount or project switch", () => {
    expect(shouldApplyPickerResult("ws-1", "ws-1", true)).toBe(true);
    expect(shouldApplyPickerResult("ws-1", "ws-2", true)).toBe(false);
    expect(shouldApplyPickerResult("ws-1", "ws-1", false)).toBe(false);
  });
});
