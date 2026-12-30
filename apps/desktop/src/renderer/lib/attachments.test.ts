import { expect, it } from "vitest";
import { splitAttachmentRefs, transferKind } from "./attachments";

it("prefers plain text when the only files are PNG images", () => {
  expect(transferKind({ types: ["text/plain"], files: [{ type: "image/png" }] })).toBe("text");
});

it("attaches a PNG without plain text", () => {
  expect(transferKind({ types: [], files: [{ type: "image/png" }] })).toBe("files");
});

it("attaches a PDF from a file drop", () => {
  expect(transferKind({ types: ["Files"], files: [{ type: "application/pdf" }] })).toBe("files");
});

it("treats a transfer without files as text", () => {
  expect(transferKind({ types: ["Files"], files: [] })).toBe("text");
});

it("preserves surrounding text and extracts the attachment name", () => {
  const ref = "@attachment:0123456789/a.png";
  expect(splitAttachmentRefs(`see ${ref} now`)).toEqual([
    { type: "text", value: "see " },
    { type: "attachment", ref, name: "a.png" },
    { type: "text", value: " now" },
  ]);
});
