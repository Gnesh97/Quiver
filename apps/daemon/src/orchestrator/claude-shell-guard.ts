import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isUnsafeGitHistoryCommand } from "@acp/adapters";
import { isReadOnlyInspectCommand } from "@acp/core";
import { hashShellCommand, readsSecretFile } from "./shell-secrets.js";

export interface ShellGuardConfig {
  inspect?: boolean;
  readOnlyOnly?: boolean;
  deniedPaths: string[];
  readOnlyPaths?: string[];
  approvedCommandHashes: string[];
}

export interface ShellGuardResult {
  blocked: boolean;
  reason?: string;
}

const SHELL_TOOL = /^(?:bash|powershell|pwsh|cmd|shell|run_command)$/i;
const MUTATING_SHELL_RE = new RegExp([
  String.raw`(?:^|[\s;&|()])(?:tee|rm|rmdir|rd|del|erase|mv|move|ren|rename|touch|mkdir|md|ni|truncate|chmod|chown|chgrp|ln|mklink|icacls|attrib|dd|install|New-Item|Set-Content|Add-Content|Out-File|Remove-Item|Rename-Item|Move-Item|Clear-Content|Set-ItemProperty)(?:\.exe)?(?=$|[\s;&|()>])`,
  String.raw`\b(?:sed|perl)\s+-i\b`,
  String.raw`\bgit(?:\.exe)?(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--[\w-]+(?:=\S+)?))*\s+(?:add|am|apply|checkout|cherry-pick|clean|clone|commit|config|fetch|gc|init|merge|mv|pull|push|rebase|reset|restore|revert|rm|stash|submodule|switch|tag|worktree)\b`,
  String.raw`\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|unlink(?:Sync)?|rmSync|mkdirSync|renameSync|copyFile(?:Sync)?|createWriteStream|os\.(?:remove|unlink))\s*\(|\bshutil\.`,
  String.raw`\bopen\([^)]*,\s*(?:mode\s*=\s*)?["'](?:[wax+]|r[bt]?\+)`
].join("|"), "i");
const COPY_CMD_RE = /^(?:cp|copy|xcopy|robocopy|rsync|copy-item)(?:\.exe)?$/i;
const ARCHIVE_EXTRACT_RE = /^(?:tar(?:\.exe)?\s+.*(?:-x|\b--extract\b)|unzip(?:\.exe)?\b)/i;
const GIT_BRANCH_VALUE_FLAGS = /^(?:--contains|--no-contains|--merged|--no-merged|--points-at|--sort|--format|--column|--abbrev|--color)$/i;
const GIT_BRANCH_MUTATING_FLAGS = /^(?:-[dDmMcCfut]|--delete|--move|--copy|--force|--set-upstream-to(?:=.*)?|--unset-upstream|--edit-description|--create-reflog|--track(?:=.*)?)$/i;

function isMutatingGitBranch(segment: string): boolean {
  const tokens = splitShellTokens(segment);
  if (!/^git(?:\.exe)?$/i.test(tokens[0] ?? "")) return false;
  let i = 1;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (token === "-C" || token === "-c" || token === "--git-dir" || token === "--work-tree" || token === "--namespace") {
      i += 2;
    } else if (token.startsWith("-")) {
      i += 1;
    } else {
      break;
    }
  }
  if (tokens[i]?.toLowerCase() !== "branch") return false;
  const args = tokens.slice(i + 1);
  let hasList = false;
  let hasPositional = false;
  for (let j = 0; j < args.length; j += 1) {
    const arg = args[j]!;
    if (arg === "--") {
      if (j + 1 < args.length) hasPositional = true;
      break;
    }
    if (GIT_BRANCH_MUTATING_FLAGS.test(arg) || /^-[a-z]*[dDmMcCfut][a-z]*$/.test(arg)) return true;
    if (arg === "--list" || arg === "-l") {
      hasList = true;
      continue;
    }
    if (GIT_BRANCH_VALUE_FLAGS.test(arg)) {
      j += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    hasPositional = true;
  }
  return !hasList && hasPositional;
}

function splitShellTokens(segment: string): string[] {
  return (segment.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? []).map((t) => t.replace(/^["']|["']$/g, ""));
}

function redirectTargets(segment: string): string[] {
  const targets: string[] = [];
  for (const match of segment.matchAll(/(?<![=-])>{1,2}\s*("[^"]*"|'[^']*'|[^\s;&|]+)/g)) {
    if (match[1]) targets.push(match[1].replace(/^["']|["']$/g, ""));
  }
  return targets;
}

function copyDestination(tokens: string[]): string[] {
  const dest: string[] = [];
  const positionals: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (/^(?:-t|--target-directory|-destination)$/i.test(token) && tokens[i + 1]) {
      dest.push(tokens[++i]!);
    } else if (/^--target-directory=/i.test(token)) {
      dest.push(token.slice(token.indexOf("=") + 1));
    } else if (!token.startsWith("-") && !/^\/[a-z?]$/i.test(token)) {
      positionals.push(token);
    }
  }
  if (dest.length > 0) return dest;
  return positionals.length >= 2 ? [positionals[positionals.length - 1]!] : positionals;
}

function archiveDestination(tokens: string[]): string[] {
  const dest: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (/^(?:-C|--directory|-d)$/i.test(token) && tokens[i + 1]) dest.push(tokens[++i]!);
  }
  return dest.length > 0 ? dest : ["."];
}

function pathForms(rawPath: string): string[] {
  const clean = rawPath.trim().replace(/[\\/]+$/, "");
  if (!clean) return [];
  const posix = clean.replace(/\\/g, "/");
  const win = clean.replace(/\//g, "\\");
  const msys = posix.replace(/^([A-Za-z]):\//, (_, drive: string) => `/${drive.toLowerCase()}/`);
  return [...new Set([clean, posix, win, msys].filter(Boolean))];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function referencesDeniedPath(command: string, deniedPaths: readonly string[]): string | null {
  const haystack = process.platform === "win32" ? command.toLowerCase() : command;
  for (const denied of deniedPaths) {
    // Claude Read/Edit rules handle globs. Shell paths are matched literally.
    if (denied.includes("*")) continue;
    for (const form of pathForms(denied)) {
      const needle = process.platform === "win32" ? form.toLowerCase() : form;
      const pattern = new RegExp(`(?:^|[\\s"'=@:<>(;,])${escapeRegExp(needle)}(?:$|[\\s"';,)|>&/\\\\])`);
      if (pattern.test(haystack)) return denied;
    }
  }
  return null;
}

function writesToReadOnlyPath(command: string, readOnlyPaths: readonly string[]): string | null {
  if (!referencesDeniedPath(command, readOnlyPaths)) return null;
  const withoutNullRedirects = command.replace(/(?:2?>\s*(?:\/dev\/null|\$null)\b)/gi, "");
  for (const rawSegment of withoutNullRedirects.split(/\r?\n|&&|\|\||[;|]/)) {
    const segment = rawSegment.trim();
    if (!segment) continue;
    for (const target of redirectTargets(segment)) {
      const hit = referencesDeniedPath(target, readOnlyPaths);
      if (hit) return hit;
    }
    const stripped = segment.replace(/(?<![=-])>{1,2}\s*(?:"[^"]*"|'[^']*'|[^\s;&|]+)/g, "").trim();
    const tokens = splitShellTokens(stripped);
    const head = tokens[0] ?? "";
    if (COPY_CMD_RE.test(head)) {
      for (const dest of copyDestination(tokens)) {
        const hit = referencesDeniedPath(dest, readOnlyPaths);
        if (hit) return hit;
      }
      continue;
    }
    if (ARCHIVE_EXTRACT_RE.test(stripped)) {
      for (const dest of archiveDestination(tokens)) {
        const hit = referencesDeniedPath(dest, readOnlyPaths);
        if (hit) return hit;
      }
      continue;
    }
    if (MUTATING_SHELL_RE.test(stripped) || isMutatingGitBranch(stripped)) {
      const hit = referencesDeniedPath(stripped, readOnlyPaths);
      if (hit) return hit;
    }
  }
  return null;
}

function extractCommand(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const toolName = typeof record.tool_name === "string" ? record.tool_name : "";
  if (toolName && !SHELL_TOOL.test(toolName)) return null;
  const input = (record.tool_input && typeof record.tool_input === "object"
    ? record.tool_input
    : record) as Record<string, unknown>;
  for (const key of ["command", "CommandLine", "cmd", "script"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

/** Evaluates a Claude Code PreToolUse hook payload against protected paths, read-only paths, and secret-file reads. */
export function evaluateShellGuard(payload: unknown, config: ShellGuardConfig): ShellGuardResult {
  const command = extractCommand(payload);
  if (!command) return { blocked: false };
  if (config.inspect && /\bgit(?:\.exe)?\b[^;&|]*?\s["']?--(?:output|no-index|ext-diff)\b/i.test(command)) {
    return { blocked: true, reason: "Blocked by Quiver: this git option writes or reads files outside the task." };
  }
  if (config.inspect && isUnsafeGitHistoryCommand(command)) {
    return { blocked: true, reason: "Blocked by Quiver: auto-edit permits Git history commands that print only metadata." };
  }
  if (config.readOnlyOnly && !isReadOnlyInspectCommand(command)) {
    return { blocked: true, reason: "Blocked by Quiver: only read-only inspection commands are allowed in chat." };
  }
  const roPath = writesToReadOnlyPath(command, config.readOnlyPaths ?? []);
  if (roPath) {
    return { blocked: true, reason: `Blocked by Quiver: command may modify read-only path ${roPath}.` };
  }
  if (!config.readOnlyOnly && config.approvedCommandHashes.includes(hashShellCommand(command))) {
    return { blocked: false };
  }
  if (readsSecretFile(command)) {
    return { blocked: true, reason: "Blocked by Quiver: command accesses a protected secret file." };
  }
  const denied = referencesDeniedPath(command, config.deniedPaths);
  if (denied) {
    return { blocked: true, reason: `Blocked by Quiver: command references protected path ${denied}.` };
  }
  return { blocked: false };
}

function runCli(): void {
  const configPath = process.env.QUIVER_SHELL_GUARD_CONFIG;
  if (!configPath) process.exit(0);
  let config: ShellGuardConfig;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<ShellGuardConfig>;
    if (!Array.isArray(parsed.deniedPaths) || !Array.isArray(parsed.approvedCommandHashes) ||
        (parsed.inspect !== undefined && typeof parsed.inspect !== "boolean") ||
        (parsed.readOnlyOnly !== undefined && typeof parsed.readOnlyOnly !== "boolean") ||
        (parsed.readOnlyPaths !== undefined &&
          (!Array.isArray(parsed.readOnlyPaths) || parsed.readOnlyPaths.some((entry) => typeof entry !== "string")))) {
      throw new Error("Invalid guard config");
    }
    config = {
      inspect: parsed.inspect,
      readOnlyOnly: parsed.readOnlyOnly,
      readOnlyPaths: parsed.readOnlyPaths,
      deniedPaths: parsed.deniedPaths.filter((entry): entry is string => typeof entry === "string"),
      approvedCommandHashes: parsed.approvedCommandHashes.filter((entry): entry is string => typeof entry === "string")
    };
  } catch (err: unknown) {
    process.stderr.write(`Blocked by Quiver: could not read shell guard config (${err instanceof Error ? err.message : String(err)}).\n`);
    process.exit(2);
  }
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    process.exit(0);
  }
  if (!raw.trim()) process.exit(0);
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stderr.write("Blocked by Quiver: invalid shell guard payload.\n");
    process.exit(2);
  }
  const result = evaluateShellGuard(payload, config);
  if (result.blocked) {
    process.stderr.write(`${result.reason ?? "Blocked by Quiver shell guard."}\n`);
    process.exit(2);
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) runCli();
