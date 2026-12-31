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
    } catch {
      rejected++;
    }
  }
  return { refs, rejected, outsideFolder };
}

export function insertAttachmentRefs(text: string, start: number, end: number, refs: readonly string[]) {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const leading = before && !/\s$/.test(before) ? " " : "";
  const inserted = before + leading + refs.join(" ");
  const trailing = /^[ \t]/.test(after) ? "" : " ";
  return { text: inserted + trailing + after, caret: inserted.length + 1 };
}
