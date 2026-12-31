import type { FileRefDestination } from "@acp/shared";
import { daemonApi, type DaemonConnection } from "../api";

export function transferKind(input: {
  types: readonly string[];
  files: readonly { type: string }[];
}): "text" | "files" {
  if (input.files.length === 0) return "text";
  if (input.types.includes("text/plain") && input.files.every(file => file.type === "image/png")) {
    return "text";
  }
  return "files";
}

type AttachmentPart =
  | { type: "text"; value: string }
  | { type: "attachment"; ref: string; name: string };

export function splitAttachmentRefs(text: string): AttachmentPart[] {
  const parts: AttachmentPart[] = [];
  let start = 0;
  for (const match of text.matchAll(/@attachment:[a-zA-Z0-9]{10}\/([^\s/\\]+?)(?=[.,!?;:)\]}]*(?:\s|$))/g)) {
    const ref = match[0];
    if (match.index > start) {
      parts.push({ type: "text", value: text.slice(start, match.index) });
    }
    parts.push({ type: "attachment", ref, name: match[1]! });
    start = match.index + ref.length;
  }
  if (start < text.length) parts.push({ type: "text", value: text.slice(start) });
  return parts;
}

export async function collectAttachmentRefs(
  conn: DaemonConnection, workspaceId: string, files: readonly File[], pathForFile: (file: File) => string,
  destination: FileRefDestination
) {
  const entries = files.map((file) => ({ file, path: pathForFile(file) }));
  const paths = entries.flatMap(({ path }) => path ? [path] : []);
  const refs: string[] = [];
  let rejected = 0;
  let outsideFolder = false;
  let outside = new Set<string>();
  if (paths.length) {
    try {
      const resolved = await daemonApi.fileRefs(conn, workspaceId, paths, destination);
      refs.push(...resolved.refs);
      for (const { file, path } of entries) {
        const ref = path ? resolved.refs.find((ref) => refName(ref) === file.name) : undefined;
        if (ref) keepPreview(workspaceId, ref, file);
      }
      outside = new Set(resolved.outside);
      rejected = resolved.refused.length;
      outsideFolder = resolved.refused.some(({ reason }) => reason === "folder_outside");
    } catch {
      rejected = paths.length;
    }
  }
  for (const { file, path } of entries) {
    if (path && !outside.has(path)) continue;
    const name = !path && file.type === "image/png"
      ? "screenshot-" + new Date().toISOString().slice(11, 19).replaceAll(":", "-") + ".png"
      : file.name;
    try {
      const uploaded = await daemonApi.uploadAttachment(conn, workspaceId, name, file);
      refs.push(uploaded.ref);
      keepPreview(workspaceId, uploaded.ref, file);
    } catch {
      rejected++;
    }
  }
  return { refs, rejected, outsideFolder };
}

/** Starts the list of attached files at the end of a draft. Invisible to whoever reads the text. */
const ATTACHED = "\u2063";
const REF_LIST = /^@[^\n]+(?:\n@[^\n]+)*$/;

/** What was typed, and the files attached to it. */
export function splitDraft(value: string): { text: string; refs: string[] } {
  const at = value.lastIndexOf(ATTACHED);
  const tail = value.slice(at + 1).trimEnd();
  if (at < 0 || !REF_LIST.test(tail)) return { text: value, refs: [] };
  return { text: value.slice(0, at).replace(/\n$/, ""), refs: tail.split("\n") };
}

export function joinDraft(text: string, refs: readonly string[]): string {
  if (!refs.length) return text;
  return (text ? text + "\n" : "") + ATTACHED + [...new Set(refs)].join("\n");
}

export function refName(ref: string): string {
  return ref.replace(/^@"?|"$/g, "").split("/").pop()!;
}

export function isImageRef(ref: string): boolean {
  return /\.(png|jpe?g|gif|webp)"?$/i.test(ref);
}

// shortcut: preview addresses are never revoked, revisit if people attach hundreds of images in one sitting.
const previews = new Map<string, string>();

// A project path is only one file within its workspace.
export function previewFor(workspaceId: string, ref: string): string | undefined {
  return previews.get(`${workspaceId}\n${ref}`);
}

function keepPreview(workspaceId: string, ref: string, file: File) {
  if (isImageRef(ref) && file instanceof Blob) previews.set(`${workspaceId}\n${ref}`, URL.createObjectURL(file));
}
