import type { VaultSyncRecord, VaultSyncStatus } from "@acp/shared";
import { describe, expect, it } from "vitest";
import {
  addSharedVaultFolder,
  canUndoVaultSync,
  pickDisplayedVaultSync,
  previousUndoableVaultSync,
  relativeSubpathInsideVault,
  removeSharedVaultFolder,
  upsertVaultSync,
  vaultSyncStatusLabel
} from "./vault";

describe("relativeSubpathInsideVault", () => {
  it.each([
    ["c:\\Users\\Me\\Vault", "C:\\Users\\Me\\Vault\\Projects\\App", "Projects/App"],
    ["//Server/Share/Vault/", "\\\\server\\share\\VAULT\\My Notes\\", "My Notes"],
    ["/vault", "/vault/🏰 300-Projects/app/", "🏰 300-Projects/app"],
    ["/", "/Notes", "Notes"],
    ["C:/", "c:\\Notes", "Notes"]
  ])("preserves folder names inside %s", (root, chosen, subpath) => {
    expect(relativeSubpathInsideVault(root, chosen)).toEqual({ ok: true, subpath });
  });

  it.each([
    ["C:\\Vault", "C:\\Vault-other\\App"],
    ["/Vault", "/vault/App"],
    ["", "/App"],
    ["/Vault", ""]
  ])("rejects invalid or outside paths for %s and %s", (root, chosen) => {
    expect(relativeSubpathInsideVault(root, chosen)).toEqual({
      ok: false, error: "Choose a folder inside the configured vault."
    });
  });

  it("rejects the vault root itself", () => {
    expect(relativeSubpathInsideVault("C:\\Vault", "c:/vault///")).toEqual({
      ok: false, error: "Choose a folder inside your vault, not the vault root itself."
    });
  });

  it.each([".git", ".OBSIDIAN", ".Trash", ".", ""])("rejects invalid segment %j", (segment) => {
    expect(relativeSubpathInsideVault("/vault", "/vault/Notes/" + segment + "/App")).toEqual({
      ok: false, error: "Protected folders cannot be used here."
    });
  });

  it("rejects parent traversal", () => {
    expect(relativeSubpathInsideVault("/vault", "/vault/Notes/../App")).toEqual({
      ok: false, error: "Choose a valid folder inside the vault."
    });
  });
});

describe("shared folders", () => {
  it("adds and removes folders without changing the original list", () => {
    const current = ["Notes"];
    expect(addSharedVaultFolder(current, "/vault", "/vault/Projects/App")).toEqual({
      ok: true, next: ["Notes", "Projects/App"]
    });
    expect(removeSharedVaultFolder(current, "Notes")).toEqual([]);
    expect(current).toEqual(["Notes"]);
  });

  it("rejects duplicates across casing and separators", () => {
    expect(addSharedVaultFolder(["projects\\app//"], "/vault", "/vault/Projects/App")).toEqual({
      ok: false, error: "That folder is already added."
    });
  });

  it("allows the sixteenth folder and rejects the seventeenth", () => {
    const folders = Array.from({ length: 15 }, (_, index) => "Folder" + index);
    expect(addSharedVaultFolder(folders, "/vault", "/vault/Notes")).toEqual({
      ok: true, next: [...folders, "Notes"]
    });
    expect(addSharedVaultFolder([...folders, "Notes"], "/vault", "/vault/App")).toEqual({
      ok: false, error: "You can add up to 16 shared folders."
    });
  });
});

const older = "2026-01-01T00:00:00Z";
const newer = "2026-01-02T00:00:00Z";

function sync(status: VaultSyncStatus, createdAt = older, taskId: string | null = null): VaultSyncRecord {
  return {
    id: status + createdAt, workspaceId: "workspace", taskId, status, mode: "preview",
    vaultSubpath: "Notes", summary: "", edits: [], commitSha: null, undoNotice: null,
    error: null, createdAt, updatedAt: createdAt
  };
}

describe("upsertVaultSync", () => {
  it("orders by creation time and replaces matching records without mutating the list", () => {
    const first = sync("running");
    const second = sync("applied", newer);
    const list = [first];
    expect(upsertVaultSync(list, second)).toEqual([second, first]);
    expect(list).toEqual([first]);
    const updated = { ...first, status: "applied" as const, updatedAt: newer };
    expect(upsertVaultSync([second, first], updated)).toEqual([second, updated]);
    expect(upsertVaultSync([updated], first)).toEqual([updated]);
  });
});

it.each([
  ["running", "Drafting notes", "working"],
  ["pending_review", "Ready to review", "attention"],
  ["applying", "Saving notes", "working"],
  ["applied", "Saved", "ready"],
  ["undoing", "Undoing", "working"],
  ["undone", "Undone", "neutral"],
  ["discarded", "Discarded", "neutral"],
  ["failed", "Failed", "failed"]
] as const)("labels %s", (status, label, tone) => {
  expect(vaultSyncStatusLabel(status)).toEqual({ label, tone });
});

describe("pickDisplayedVaultSync", () => {
  it.each(["running", "applying", "undoing"] as const)("prioritizes %s over review", (status) => {
    const active = sync(status);
    expect(pickDisplayedVaultSync([sync("pending_review", newer), active], null)).toBe(active);
  });

  it("prefers the newest review over a task result", () => {
    const review = sync("pending_review", newer);
    expect(pickDisplayedVaultSync([sync("pending_review"), sync("failed", newer, "task"), review], "task")).toBe(review);
  });

  it.each(["applied", "undone", "failed"] as const)("prefers the newest task result when %s", (status) => {
    const result = sync(status, newer, "task");
    const saved = sync("applied", newer, "other");
    expect(pickDisplayedVaultSync([saved, sync("failed", older, "task"), result], "task")).toBe(result);
  });

  it("falls back to the newest saved notes or null", () => {
    const saved = sync("applied", newer);
    const discarded = sync("discarded", newer, "task");
    expect(pickDisplayedVaultSync([discarded, sync("applied"), saved], "task")).toBe(saved);
    expect(pickDisplayedVaultSync([sync("failed"), saved], null)).toBe(saved);
    expect(pickDisplayedVaultSync([discarded], "task")).toBeNull();
    expect(pickDisplayedVaultSync([], null)).toBeNull();
  });
});

it("allows undo only for saved notes with edits", () => {
  const edits: VaultSyncRecord["edits"] = [{
    relPath: "Notes/App.md", action: "create", summary: "New note", content: "Hello",
    baseHash: null, appliedHash: null
  }];
  expect(canUndoVaultSync({ ...sync("applied"), edits })).toBe(true);
  expect(canUndoVaultSync(sync("applied"))).toBe(false);
  expect(canUndoVaultSync({ ...sync("undone"), edits })).toBe(false);
});

it("rejects backslashes in POSIX vault folder picks and keeps undoable/undone states visible", () => {
  expect(relativeSubpathInsideVault("/vault", "/vault/Client\\Archive")).toEqual({
    ok: false, error: "Folder names containing backslashes are not supported."
  });
  const baseEdit = { relPath: "note.md", action: "create" as const, summary: "Add", content: "hi", baseHash: null, appliedHash: "h" };
  const olderUndoable = {
    id: "vs_1", workspaceId: "ws", taskId: null, status: "applied" as const, mode: "preview" as const,
    vaultSubpath: "Notes", summary: "Saved", edits: [baseEdit], commitSha: null, undoNotice: null, error: null,
    createdAt: "2026-12-29T10:00:00.000Z", updatedAt: "2026-12-29T10:00:00.000Z"
  };
  const newerNoop = { ...olderUndoable, id: "vs_2", edits: [], createdAt: "2026-12-29T10:01:00.000Z", updatedAt: "2026-12-29T10:01:00.000Z" };
  expect(pickDisplayedVaultSync([newerNoop, olderUndoable], null)?.id).toBe("vs_1");

  const projectUndone = { ...newerNoop, id: "vs_3", status: "undone" as const, undoNotice: "Newer commits kept.", createdAt: "2026-12-29T10:02:00.000Z", updatedAt: "2026-12-29T10:02:00.000Z" };
  expect(pickDisplayedVaultSync([projectUndone, olderUndoable], null)).toMatchObject({ id: "vs_3", undoNotice: "Newer commits kept." });
  expect(previousUndoableVaultSync([projectUndone, newerNoop, olderUndoable], "vs_3")?.id).toBe("vs_1");
  expect(relativeSubpathInsideVault("/vault", "/vault/Client ")).toEqual({
    ok: false, error: "Rename the folder to remove leading or trailing spaces."
  });
});
