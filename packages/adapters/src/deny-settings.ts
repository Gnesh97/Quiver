function claudePathForms(absPath: string): string[] {
  const posix = absPath.replace(/\\/g, "/");
  // Claude Code silently ignores `Read(C:/...)` on Windows, so drive letters become `/c/...`.
  const rooted = posix.replace(/^([A-Za-z]):\//, (_, drive: string) => `/${drive.toLowerCase()}/`);
  return rooted.startsWith("/") ? [`/${rooted}`, rooted] : [rooted];
}

// A folder rule alone does not reach the files inside the folder.
const withDescendants = (p: string) => {
  const dir = p.replace(/[\\/]+$/, "");
  return [dir, `${dir}/**`];
};

function denyRules(adapterId: string, paths: string[], readOnlyPaths: string[]): string[] {
  if (adapterId === "antigravity-cli") {
    return [
      ...paths.flatMap((p) => [`read_file(${p})`, `write_file(${p})`]),
      ...readOnlyPaths.flatMap(withDescendants).map((p) => `write_file(${p})`)
    ];
  }
  if (adapterId === "claude-code") {
    const writes = (p: string) => [`Edit(${p})`, `Write(${p})`];
    return [
      ...paths.flatMap(claudePathForms).flatMap((p) => [`Read(${p})`, ...writes(p)]),
      // Claude Code never matches Write() rules; Edit() covers every file-writing tool.
      ...readOnlyPaths.flatMap(claudePathForms).flatMap(withDescendants).map((p) => `Edit(${p})`)
    ];
  }
  return [];
}

// Codex has no rules: its sandbox already runs commands inside the worktree.
function allowRules(adapterId: string, commands: string[]): string[] {
  // Claude Code uses either shell on Windows.
  if (adapterId === "claude-code") return commands.flatMap((c) => [`Bash(${c})`, `PowerShell(${c})`]);
  if (adapterId === "antigravity-cli") return commands.map((c) => `command(${c})`);
  return [];
}

export interface CliMcpSettings {
  serverName?: string;
  readOnly: boolean;
  deniedServers?: string[];
}

export function buildCliSettingsPayload(
  adapterId: string,
  deniedAbsPaths: string[],
  mcp?: CliMcpSettings,
  readOnlyPaths: string[] = [],
  /** Command lines the CLI may run without asking. */
  allowedCommands: string[] = [],
  /** Blocking PreToolUse command for Claude Code shell calls in Full auto. */
  shellGuardCommand?: string
): Record<string, unknown> | null {
  const clean = (paths: string[]) => paths.map((p) => p.trim()).filter(Boolean);
  const deny = denyRules(adapterId, clean(deniedAbsPaths), clean(readOnlyPaths));
  // Headless agy auto-denies unconfigured MCP tools and has no --strict-mcp-config flag.
  const agyMcp = adapterId === "antigravity-cli" ? mcp : undefined;
  const allow: string[] = [];
  if (agyMcp?.readOnly) {
    deny.push("write_file(*)", "command(*)", "unsandboxed(*)");
    if (!agyMcp.serverName) {
      deny.push("mcp(*)");
    } else {
      allow.push(`mcp(${agyMcp.serverName}/*)`);
      for (const server of agyMcp.deniedServers ?? []) {
        const name = server.trim();
        if (name && name !== agyMcp.serverName) deny.push(`mcp(${name}/*)`);
      }
    }
  } else if (agyMcp) {
    // Deny > Ask > Allow keeps explicit Quiver and user deny/ask rules in force.
    allow.push("mcp(*)");
  }
  allow.push(...allowRules(adapterId, allowedCommands));
  const hooks = adapterId === "claude-code" && shellGuardCommand
    ? { PreToolUse: [{ matcher: "Bash|PowerShell", hooks: [{ type: "command", command: shellGuardCommand }] }] }
    : undefined;
  if (deny.length === 0 && allow.length === 0 && !hooks) return null;
  return {
    ...(deny.length > 0 || allow.length > 0 ? {
      permissions: {
        ...(allow.length > 0 ? { allow } : {}),
        ...(deny.length > 0 ? { deny: Array.from(new Set(deny)) } : {})
      }
    } : {}),
    ...(hooks ? { hooks } : {})
  };
}
