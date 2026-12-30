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
