import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  asciiFileName,
  expandAttachmentRefs,
  MAX_ATTACHMENT_BYTES,
  pruneAttachments,
  saveAttachment,
} from "./attachments.js";

describe("attachments", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "attachments-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("stores bytes under a safe ASCII basename and a unique ID", () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const saved = saveAttachment(dataDir, "w", "../ekran görüntüsü.png", bytes);
    expect(saved.ref).toMatch(/^@attachment:[0-9a-f]{10}\/ekran_goruntusu\.png$/);
    expect(saved.name).toBe("ekran_goruntusu.png");
    const path = join(dataDir, "attachments", "w", saved.ref.slice("@attachment:".length));
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    expect(saveAttachment(dataDir, "w", saved.name, bytes).ref).not.toBe(saved.ref);
    expect(asciiFileName("CON.txt")).toBe("_CON.txt");
    expect(asciiFileName("ı")).toBe("i");
    expect(asciiFileName("")).toBe("file");
    expect(asciiFileName("a".repeat(110) + ".pdf")).toHaveLength(100);
  });

  it("rejects unsupported extensions, oversized uploads and unsafe workspace IDs", () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(10 * 1024 * 1024);
    expect(() => saveAttachment(dataDir, "w", "a.exe", new Uint8Array(1))).toThrow();
    expect(() => saveAttachment(dataDir, "w", "a.txt", new Uint8Array(MAX_ATTACHMENT_BYTES + 1))).toThrow();
    expect(() => saveAttachment(dataDir, "../w", "a.txt", new Uint8Array(1))).toThrow();
  });

  it("expands known workspace refs and deduplicates directories and images", () => {
    const image = saveAttachment(dataDir, "w", "a.PNG", Uint8Array.of(1));
    const doc = saveAttachment(dataDir, "w", "a.md", Uint8Array.of(2));
    const root = join(dataDir, "attachments", "w");
    const picture = join(root, image.ref.slice("@attachment:".length));
    const notes = join(root, doc.ref.slice("@attachment:".length));
    const text = `See (${image.ref}), ${doc.ref} and ${image.ref}.`;
    expect(expandAttachmentRefs(text, dataDir, "w")).toEqual({
      text: `See (${picture}), ${notes} and ${picture}.`,
      dirs: [dirname(picture), dirname(notes)],
      images: [picture],
    });
    const unknown = `${image.ref}/../a.PNG ${image.ref}\\..\\a.PNG @attachment:0000000000/a.txt @attachment:0000000000/../a.txt`;
    expect(expandAttachmentRefs(unknown, dataDir, "w")).toEqual({ text: unknown, dirs: [], images: [] });
    expect(expandAttachmentRefs(image.ref, dataDir, "other")).toEqual({ text: image.ref, dirs: [], images: [] });
  });

  it("prunes only expired attachment directories", () => {
    const now = Date.now();
    const dirs = [31, 29].map((days) => {
      const { ref } = saveAttachment(dataDir, "w", "a.txt", Uint8Array.of(1));
      const dir = dirname(join(dataDir, "attachments", "w", ref.slice("@attachment:".length)));
      const date = new Date(now - days * 86400000);
      utimesSync(dir, date, date);
      return dir;
    });
    pruneAttachments(dataDir, now);
    expect(dirs.map(existsSync)).toEqual([false, true]);
  });
});
