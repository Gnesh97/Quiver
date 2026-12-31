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

// Shared by agy's whole-line rules and Claude's PreToolUse hook. A colon can select
// a blob, which git show prints even with --stat. Keep revisions separate from options.
const REVISION = "[A-Za-z0-9_][A-Za-z0-9_./~-]*";
const METADATA = "--(?:stat|shortstat|numstat|name-only|name-status|summary|no-patch)";
const DISPLAY = "--(?:oneline|decorate|no-decorate|no-color|no-show-signature)";
const LOG_OPTIONS = [
  REVISION, METADATA, DISPLAY, "--(?:all|first-parent|no-merges|merges|reverse)",
  "-[GS][ \\t]*[A-Za-z0-9_][A-Za-z0-9_-]*",
  "(?:-n[ \\t]*|--max-count=|-)[0-9]+", "--(?:since|until|after|before)=[A-Za-z0-9][A-Za-z0-9.:+-]*"
].join("|");

// Require a metadata flag on either side of the revision for commands that default to patches.
function metadataOnly(command: string, options: string): string {
  const args = `(?:[ \\t]+(?:${options}))*`;
  return `git ${command}${args}[ \\t]+${METADATA}${args}`;
}

const GIT_METADATA = [
  `git log(?:[ \\t]+(?:${LOG_OPTIONS}))*`,
  metadataOnly("show", `${REVISION}|${DISPLAY}`),
  metadataOnly("diff", `${REVISION}|--(?:cached|staged|no-color)`)
];
const METADATA_LINE = new RegExp(`^(?:${GIT_METADATA.join("|")})$`);
// Detect embedded invocations and global options too, but only allow a standalone metadata command.
const GIT_HISTORY = new RegExp([
  String.raw`(?:^|[\s\\/"';&|(])git(?:\.exe)?["']?`,
  String.raw`(?:[ \t]+(?:-[Cc]|--(?:git-dir|work-tree|namespace|config-env))[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|[^-\s"';&|][^\s;&|]*)|[ \t]+-[^\s;&|]+)*`,
  String.raw`[ \t]+["']?(?:diff|log|show|cat-file)(?=$|[\s"';&|()<>])`
].join(""), "i");

export function isUnsafeGitHistoryCommand(command: string): boolean {
  if (!GIT_HISTORY.test(command)) return false;
  const line = command.replace(/^[ \t]*git(?:\.exe)?(?=[ \t]|$)/i, "git").replace(/[ \t]+$/, "");
  return !METADATA_LINE.test(line);
}

// Claude rules are prefixes. The hook checks the complete command before execution.
const CLAUDE_INSPECT = [
  "git status:*", "git branch", "git branch --show-current", "git branch --list:*",
  "git log:*", "git show:*", "git diff:*", "ls:*"
];
const AGY_ARGS = "( [^;&|<>`$\\r\\n]*)?";
const AGY_INSPECT = [
  `regex:git status${AGY_ARGS}`,
  "regex:git branch( (--show-current|--list|-a|-r|-v|-vv))*",
  ...GIT_METADATA.map((line) => `regex:${line}`),
  `regex:ls${AGY_ARGS}`
];
const AGY_GIT = String.raw`(?:.*[;&|][ \t]*)?[ \t]*["']?(?:[^\s;&|"']*[\\/])?git(?:\.exe)?["']?`;
// git options that write a file or read one outside the repository. Claude's are caught by the shell guard.
const AGY_UNSAFE_FLAGS = String.raw`regex:${AGY_GIT}[ \t]+(?:[^;&|\r\n]*[ \t])?["']?--(?:output|no-index|ext-diff|textconv)["']?(?:[=\s].*)?`;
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
  // An exact verification command could otherwise override agy's headless default refusal.
  const commands = adapterId === "antigravity-cli" && worker?.inspect
    ? allowedCommands.filter((command) => !isUnsafeGitHistoryCommand(command))
    : allowedCommands;
  allow.push(...allowRules(adapterId, commands));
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
