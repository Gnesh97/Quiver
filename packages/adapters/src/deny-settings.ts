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

// Read-only commands a task worker may run without asking. Claude rules are prefixes; an agy rule must match the whole line.
const CLAUDE_INSPECT = ["git status:*", "git diff:*", "git log:*", "git show:*", "git branch", "git branch --show-current", "git branch --list:*", "ls:*"];
const AGY_ARGS = "( [^;&|<>`$]*)?";
const AGY_INSPECT = [
  `regex:git (status|diff|log|show)${AGY_ARGS}`,
  "regex:git branch( (--show-current|--list|-a|-r|-v|-vv))*",
  `regex:ls${AGY_ARGS}`
];
// git options that write a file or read one outside the repository. Claude's are caught by the shell guard.
const AGY_UNSAFE_FLAGS = "regex:.*\\s--(output|no-index|ext-diff|textconv)(\\W.*)?";
const DENIED_GIT = ["git push", "git reset --hard", "git clean"];

function workerRules(adapterId: string, inspect: boolean): { allow: string[]; deny: string[] } {
  if (adapterId === "claude-code") {
    return {
      allow: inspect ? allowRules(adapterId, CLAUDE_INSPECT) : [],
      deny: allowRules(adapterId, DENIED_GIT.map((c) => `${c}:*`))
    };
  }
  if (adapterId === "antigravity-cli") {
    return {
      allow: inspect ? allowRules(adapterId, AGY_INSPECT) : [],
      deny: [
        ...DENIED_GIT.map((c) => `command(regex:(.*[;&|]\\s*)?${c}(\\s.*)?)`),
        ...(inspect ? [`command(${AGY_UNSAFE_FLAGS})`] : [])
      ]
    };
  }
  return { allow: [], deny: [] };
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
  /** Blocking PreToolUse command for Claude Code shell calls. */
  shellGuardCommand?: string,
  /** Set for a task worker that may change files. `inspect` also allows the read-only commands. */
  worker?: { inspect: boolean }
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
  if (worker) {
    const rules = workerRules(adapterId, worker.inspect);
    allow.push(...rules.allow);
    deny.push(...rules.deny);
  }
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
