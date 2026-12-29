export function shortenDisplayPath(rawPath: string, maxChars = 48): string {
  const path = rawPath
    .replace(/^\/(?:Users|home)\/[^/]+(?:\/$)?/, "~")
    .replace(/^[a-z]:[\\/]users[\\/][^\\/]+(?:[\\/]$)?/i, "~");
  const limit = Math.floor(maxChars) || 0;
  if ([...path].length <= limit) return path;
  if (limit < 1) return "";

  const root = path.match(/^(?:[a-z]:[\\/]|~[\\/]|[\\/]+)/i)?.[0] ?? "";
  const separator = root.at(-1) ?? path.match(/[\\/]/)?.[0] ?? "/";
  const segments = path.slice(root.length).split(separator).filter(Boolean);
  const firstPrefix = `${root}${segments[0] ?? ""}${separator}`;
  const tail = `…${separator}${segments.slice(-2).join(separator)}`;

  if (segments.length > 3 && [...(firstPrefix + tail)].length <= limit) return firstPrefix + tail;
  if (segments.length > 2 && [...(root + tail)].length <= limit) return root + tail;

  const prefix = segments.length > 1 && [...firstPrefix].length + 1 < limit ? firstPrefix : root;
  const last = [...(segments.at(-1) ?? "")];
  const room = limit - [...prefix].length - 1;
  if (room <= 0) return `${[...prefix].slice(0, limit - 1).join("")}…`;
  if (last.length < room && segments.length > 1) return `${prefix}…${separator}${last.join("")}`;
  return `${prefix}…${last.slice(-room).join("")}`;
}
