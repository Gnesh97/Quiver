import { afterEach, expect, it, vi } from "vitest";
import { daemonApi } from "../api";
import { collectAttachmentRefs, insertAttachmentRefs, splitAttachmentRefs, transferKind } from "./attachments";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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

it("replaces the selection and separates file references from surrounding words", () => {
  const refs = ["@README.md", "@attachment:0123456789/a.png"];
  const inserted = `see ${refs.join(" ")} `;
  expect(insertAttachmentRefs("see-old-now", 3, 8, refs)).toEqual({
    text: inserted + "now", caret: inserted.length,
  });
});

it("places the caret after an existing separator so a project reference is complete", () => {
  const text = "see @README.md now";
  expect(insertAttachmentRefs("see now", 3, 3, ["@README.md"])).toEqual({
    text, caret: text.indexOf("now"),
  });
});

it("resolves disk paths and uploads only outside files and pathless clipboard files", async () => {
  const conn = { baseUrl: "http://127.0.0.1", wsUrl: "", token: "", outdated: false };
  const workspace = "project";
  const readme = new File(["notes"], "Project notes.md");
  const outside = new File(["pdf"], "outside.pdf");
  const folder = new File([], "folder");
  const privateFile = new File([], "private.txt");
  const screenshot = new File(["png"], "image.png", { type: "image/png" });
  const paths = new Map([
    [readme, "C:\\project\\Project notes.md"], [outside, "C:\\outside.pdf"],
    [folder, "C:\\folder"], [privateFile, "C:\\project\\private.txt"],
  ]);
  const fetch = vi.fn().mockResolvedValue(Response.json({
    refs: ['@"Project notes.md"'], outside: [paths.get(outside)!],
    refused: [{ path: paths.get(folder)!, reason: "folder_outside" }, { path: paths.get(privateFile)!, reason: "private" }],
  }));
  vi.stubGlobal("fetch", fetch);
  const upload = vi.spyOn(daemonApi, "uploadAttachment")
    .mockResolvedValueOnce({ ref: "@attachment:0123456789/outside.pdf", name: "outside.pdf" })
    .mockResolvedValueOnce({ ref: "@attachment:9876543210/screenshot.png", name: "screenshot.png" });
  const result = await collectAttachmentRefs(conn, workspace, [...paths.keys(), screenshot], (file) => paths.get(file) ?? "", "chat");

  expect(fetch).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1/api/workspaces/project/file-refs", expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ paths: [...paths.values()], destination: "chat" }),
  }));
  expect(upload.mock.calls).toEqual([
    [conn, workspace, "outside.pdf", outside],
    [conn, workspace, expect.stringMatching(/^screenshot-\d{2}-\d{2}-\d{2}\.png$/), screenshot],
  ]);
  expect(result).toEqual({
    refs: ['@"Project notes.md"', "@attachment:0123456789/outside.pdf", "@attachment:9876543210/screenshot.png"],
    rejected: 2, outsideFolder: true,
  });
});
