import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isReadOnlyInspectCommand } from "@acp/core";
import { hashShellCommand, readsSecretFile } from "./shell-secrets.js";

export interface ShellGuardConfig {
  readOnlyOnly?: boolean;
  deniedPaths: string[];
  approvedCommandHashes: string[];
}

export interface ShellGuardResult {
  blocked: boolean;
  reason?: string;
}

const SHELL_TOOL = /^(?:bash|powershell|pwsh|cmd|shell|run_command)$/i;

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
    for (const form of pathForms(denied)) {
      const needle = process.platform === "win32" ? form.toLowerCase() : form;
      const pattern = new RegExp(`(?:^|[\\s"'=@:<(;,])${escapeRegExp(needle)}(?:$|[\\s"';,)|>&/\\\\])`);
      if (pattern.test(haystack)) return denied;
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

/** Evaluates a Claude Code PreToolUse hook payload against protected paths and secret-file reads. */
export function evaluateShellGuard(payload: unknown, config: ShellGuardConfig): ShellGuardResult {
  const command = extractCommand(payload);
  if (!command) return { blocked: false };
  if (config.readOnlyOnly && !isReadOnlyInspectCommand(command)) {
    return { blocked: true, reason: "Blocked by Quiver: only read-only inspection commands are allowed in chat." };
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
        (parsed.readOnlyOnly !== undefined && typeof parsed.readOnlyOnly !== "boolean")) {
      throw new Error("Invalid guard config");
    }
    config = {
      readOnlyOnly: parsed.readOnlyOnly,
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
