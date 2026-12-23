function claudePathForms(absPath: string): string[] {
  const posix = absPath.replace(/\\/g, "/");
  // Claude Code silently ignores `Read(C:/...)` on Windows, so drive letters become `/c/...`.
  const rooted = posix.replace(/^([A-Za-z]):\//, (_, drive: string) => `/${drive.toLowerCase()}/`);
  return rooted.startsWith("/") ? [`/${rooted}`, rooted] : [rooted];
}

export function buildCliSettingsPayload(
  adapterId: string,
  deniedAbsPaths: string[]
): Record<string, unknown> | null {
  const paths = deniedAbsPaths.map((p) => p.trim()).filter(Boolean);
  if (paths.length === 0) return null;

  let deny: string[];
  if (adapterId === "antigravity-cli") {
    deny = paths.flatMap((p) => [`read_file(${p})`, `write_file(${p})`]);
  } else if (adapterId === "claude-code") {
    deny = paths.flatMap(claudePathForms).flatMap((p) => [`Read(${p})`, `Edit(${p})`, `Write(${p})`]);
  } else {
    return null;
  }

  return { permissions: { deny: Array.from(new Set(deny)) } };
}
