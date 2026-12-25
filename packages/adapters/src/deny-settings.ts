function claudePathForms(absPath: string): string[] {
  const posix = absPath.replace(/\\/g, "/");
  // Claude Code silently ignores `Read(C:/...)` on Windows, so drive letters become `/c/...`.
  const rooted = posix.replace(/^([A-Za-z]):\//, (_, drive: string) => `/${drive.toLowerCase()}/`);
  return rooted.startsWith("/") ? [`/${rooted}`, rooted] : [rooted];
}

function denyRules(adapterId: string, paths: string[], readOnlyPaths: string[]): string[] {
  if (adapterId === "antigravity-cli") {
    return [
      ...paths.flatMap((p) => [`read_file(${p})`, `write_file(${p})`]),
      ...readOnlyPaths.map((p) => `write_file(${p})`)
    ];
  }
  if (adapterId === "claude-code") {
    const writes = (p: string) => [`Edit(${p})`, `Write(${p})`];
    return [
      ...paths.flatMap(claudePathForms).flatMap((p) => [`Read(${p})`, ...writes(p)]),
      ...readOnlyPaths.flatMap(claudePathForms).flatMap(writes)
    ];
  }
  return [];
}

export function buildCliSettingsPayload(
  adapterId: string,
  deniedAbsPaths: string[],
  mcp?: { serverName: string; readOnly: boolean },
  readOnlyPaths: string[] = []
): Record<string, unknown> | null {
  const clean = (paths: string[]) => paths.map((p) => p.trim()).filter(Boolean);
  const deny = denyRules(adapterId, clean(deniedAbsPaths), clean(readOnlyPaths));
  // Headless agy auto-denies MCP tools without an allow rule.
  const agyMcp = adapterId === "antigravity-cli" ? mcp : undefined;
  if (agyMcp?.readOnly) deny.push("write_file(*)", "command(*)", "unsandboxed(*)");
  if (deny.length === 0 && !agyMcp) return null;
  return {
    permissions: {
      ...(agyMcp ? { allow: [`mcp(${agyMcp.serverName}/*)`] } : {}),
      ...(deny.length > 0 ? { deny: Array.from(new Set(deny)) } : {})
    }
  };
}
