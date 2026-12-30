import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  childEnv, effectiveDenyPaths, loadAcpConfig, matchDenyPath, ProcessError, resolveExecutable, runProcess, scrubSecretsAndPii
} from "@acp/core";
import { RuntimeInfoSchema, SafeRelPathSchema, TaskSchema } from "@acp/shared";
import { daemonPrivatePaths } from "../paths.js";

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
const MAX_OUTPUT_BYTES = 32_768;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_SCAN_ENTRIES = 20_000;
const PARTIAL_SEARCH = "Partial search: one or more matching files exceeded the 256 KiB preview limit.";
const SAFE_GIT_FLAGS = [
  "--no-pager", "--literal-pathspecs", "-c", "color.ui=false",
  "-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "core.quotePath=false",
  "-c", "diff.suppressBlankEmpty=false", "-c", "log.showSignature=false", "-c", "diff.external="
];
const positiveInteger = RuntimeInfoSchema.shape.pid;
const shortText = TaskSchema.shape.prompt.max(500);
const privateKey = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

function scrub(text: string, preserveLines = false): string {
  // A bounded process capture can end before a PEM footer.
  return scrubSecretsAndPii(text.replace(privateKey, (secret) =>
    "[REDACTED_SECRET]" + (preserveLines ? "\n".repeat(secret.split("\n").length - 1) : ""))).text;
}

function textResult(text: string) {
  const bytes = Buffer.from(scrub(text));
  const result = new TextDecoder().decode(bytes.subarray(0, MAX_OUTPUT_BYTES), { stream: true });
  return { content: [{ type: "text" as const, text: result }] };
}

function normalizeRelative(input: string): string {
  const normalized = input.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /[:\0]/.test(normalized) || normalized.split("/").includes("..")) {
    throw new Error("Path must stay inside the workspace.");
  }
  return path.posix.normalize(normalized).replace(/\/$/, "") || ".";
}

function isInside(relative: string): boolean {
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function workspaceIo<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw new Error("Workspace path is unavailable.");
    throw error;
  }
}

function workspaceAccess(rootPath: string, dataDir: string) {
  const root = fs.realpathSync.native(rootPath);
  const configFile = path.join(root, ".acp.yaml");
  let config: ReturnType<typeof loadAcpConfig>;
  try {
    const stat = fs.lstatSync(configFile, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.size > MAX_FILE_BYTES)) throw new Error();
    config = loadAcpConfig(root);
  } catch {
    throw new Error("Workspace inspection could not load its path policy.");
  }
  const denyPaths = effectiveDenyPaths(config);
  const envTarget = config && normalizeRelative(config.env.target).toLowerCase();
  const privatePaths = daemonPrivatePaths(dataDir).flatMap((file) => {
    const resolved = fs.existsSync(file) ? fs.realpathSync.native(file) : path.resolve(file);
    return [path.relative(root, resolved), path.relative(root, file)]
      .filter(isInside).map((rel) => rel.replace(/\\/g, "/").toLowerCase());
  });
  const denied = (rel: string) => {
    const lower = rel.toLowerCase();
    return lower.split("/").some((part) => part === ".git" || part === "node_modules") ||
      Boolean(envTarget && (lower === envTarget || lower.startsWith(envTarget + "/"))) ||
      privatePaths.some((entry) => entry === "" || lower === entry || lower.startsWith(entry + "/")) ||
      matchDenyPath(rel, denyPaths);
  };

  function requireAllowed(file: string): string {
    const relative = path.relative(root, file);
    const canonical = relative.replaceAll(path.sep, "/") || ".";
    if (!isInside(relative) || denied(canonical)) throw new Error("Path is outside the allowed workspace.");
    return canonical;
  }

  function checked(input: string, allowMissing = false) {
    const relative = normalizeRelative(input);
    if (denied(relative)) throw new Error("Path is denied by workspace policy.");
    let file = root;
    for (const part of relative.split("/")) {
      const next = path.join(file, part);
      if (fs.lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
        file = fs.realpathSync.native(next);
        requireAllowed(file);
      } else {
        file = next;
      }
    }
    if (!allowMissing || fs.existsSync(file)) file = fs.realpathSync.native(file);
    return { file, relative, canonical: requireAllowed(file) };
  }
  return { root, denied, checked };
}

type WorkspaceAccess = ReturnType<typeof workspaceAccess>;

function* files(access: WorkspaceAccess, dir: string, state?: { truncated: boolean }): Generator<string> {
  const queue = [normalizeRelative(dir)];
  let scanned = 0;
  for (const folder of queue) {
    const { file, canonical } = workspaceIo(() => access.checked(folder));
    const entries = workspaceIo(() => fs.opendirSync(file));
    try {
      for (let entry = workspaceIo(() => entries.readSync()); entry; entry = workspaceIo(() => entries.readSync())) {
        if (++scanned > MAX_SCAN_ENTRIES) {
          if (state) state.truncated = true;
          return;
        }
        if (/[\\:]/.test(entry.name)) continue;
        const relative = path.posix.join(folder, entry.name);
        if (access.denied(relative) || access.denied(path.posix.join(canonical, entry.name))) continue;
        if (entry.isDirectory()) queue.push(relative);
        else if (entry.isFile()) yield relative;
      }
    } finally {
      entries.closeSync();
    }
  }
}

async function readTextAsync(access: WorkspaceAccess, relative: string) {
  const { file } = access.checked(relative);
  const before = await fs.promises.stat(file, { bigint: true });
  if (!before.isFile()) throw new Error("Path must be a regular file.");
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    const after = await fs.promises.stat(access.checked(relative).file, { bigint: true });
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.ino !== after.ino || opened.dev !== after.dev) {
      throw new Error("File changed during workspace inspection.");
    }
    const buffer = Buffer.alloc(Math.min(Number(opened.size), MAX_FILE_BYTES));
    let bytes = 0;
    while (bytes < buffer.length) {
      const { bytesRead } = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (!bytesRead) break;
      bytes += bytesRead;
    }
    const data = buffer.subarray(0, bytes);
    if (data.includes(0)) throw new Error("Binary files are excluded from workspace inspection.");
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: bytes === MAX_FILE_BYTES });
      return { text, truncated: opened.size > BigInt(MAX_FILE_BYTES) };
    } catch {
      throw new Error("File is not valid UTF-8 text.");
    }
  } finally {
    await handle.close();
  }
}

function readText(access: WorkspaceAccess, relative: string) {
  const { file } = access.checked(relative);
  const before = fs.statSync(file, { bigint: true });
  if (!before.isFile()) throw new Error("Path must be a regular file.");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const after = fs.statSync(access.checked(relative).file, { bigint: true });
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.ino !== after.ino || opened.dev !== after.dev) {
      throw new Error("File changed during workspace inspection.");
    }
    const buffer = Buffer.alloc(Math.min(Number(opened.size), MAX_FILE_BYTES));
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, bytes);
      if (!count) break;
      bytes += count;
    }
    const data = buffer.subarray(0, bytes);
    if (data.includes(0)) throw new Error("Binary files are excluded from workspace inspection.");
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: bytes === MAX_FILE_BYTES });
      return { text, truncated: opened.size > BigInt(MAX_FILE_BYTES) };
    } catch {
      throw new Error("Binary files are excluded from workspace inspection.");
    }
  } finally {
    fs.closeSync(fd);
  }
}

function run(binary: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  const executable = resolveExecutable(binary, args, { cwd });
  return runProcess(executable.command, executable.args, { cwd, env, timeoutMs: 5_000, maxOutputChars: MAX_FILE_BYTES });
}

// Selecting files by raw content would let the partial-scan flag reveal secret matches.
async function searchCandidates(access: WorkspaceAccess, glob?: string) {
  try {
    const { stdout } = await run("rg", [
      "--no-config", "--files", "--null", "--hidden", "--path-separator", "/",
      ...(glob ? ["--glob", glob] : []), "--glob", "!**/.git/**", "--glob", "!**/node_modules/**", "--", "."
    ], access.root);
    return { paths: stdout.split("\0").filter(Boolean), truncated: false };
  } catch (error) {
    if (error instanceof ProcessError && error.reason === "1") return { paths: [], truncated: false };
    if (error instanceof ProcessError && error.reason === "output too large") {
      return { paths: error.stdout.split("\0").slice(0, -1), truncated: true };
    }
    const state = { truncated: false };
    return {
      paths: files(access, ".", state),
      get truncated() { return state.truncated; }
    };
  }
}

function allowedGitPath(access: WorkspaceAccess, relative: string) {
  if (relative.includes("\\")) return false;
  try {
    access.checked(relative, true);
    return true;
  } catch {
    return false;
  }
}

/** The paths a person's Lead may be told about. None when the path policy cannot be read. */
export function visiblePaths(rootPath: string, dataDir: string, files: string[]): string[] {
  try {
    const access = workspaceAccess(rootPath, dataDir);
    return files.filter((file) => allowedGitPath(access, file));
  } catch {
    return [];
  }
}

async function repositoryGit(root: string, worktree: boolean) {
  const gitEntry = workspaceIo(() => fs.lstatSync(path.join(root, ".git"), { throwIfNoEntry: false }));
  if (!gitEntry || gitEntry.isSymbolicLink()) throw new Error("Workspace is not a Git repository.");
  const env = { ...childEnv(undefined, Object.keys(process.env).filter((key) => /^GIT_/i.test(key))),
    GIT_WORK_TREE: root, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };
  const flags = [...SAFE_GIT_FLAGS];
  const git = (args: string[]) => run("git", [...flags, ...args], root, env);
  if (worktree) {
    // Status and diff can call clean filters when comparing worktree files with the index.
    const filters = await git(["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process|required)$"])
      .then(({ stdout }) => stdout, (error: unknown) => {
        if (error instanceof ProcessError && error.reason === "1") return "";
        throw new Error("Could not inspect Git filter settings.");
      });
    for (const key of new Set(filters.split("\0").filter(Boolean))) {
      flags.push("-c", key + (key.endsWith(".required") ? "=false" : "="));
    }
  }
  return async (args: string[], nulDelimited = false): Promise<string> => {
    try {
      return (await git(args)).stdout;
    } catch (error) {
      if (error instanceof ProcessError && error.reason === "output too large") {
        return nulDelimited ? error.stdout.slice(0, error.stdout.lastIndexOf("\0") + 1) : error.stdout;
      }
      throw new Error("Git inspection failed.");
    }
  };
}

export function registerInspectTools(
  server: McpServer, getRootPath: () => string, dataDir: string, requireAttempt?: () => void
): void {
  const access = () => {
    requireAttempt?.();
    return workspaceIo(() => workspaceAccess(getRootPath(), dataDir));
  };
  const result = (text: string) => {
    requireAttempt?.();
    return textResult(text);
  };

  server.registerTool("repo_list_files", {
    description: "List relative file paths below a workspace directory, one per line (default 200, maximum 500).",
    inputSchema: { dir: SafeRelPathSchema.optional(), limit: positiveInteger.optional() },
    annotations: READ_ONLY
  }, async ({ dir = ".", limit = 200 }) => {
    const listed: string[] = [];
    for (const file of files(access(), dir)) {
      listed.push(file);
      if (listed.length >= Math.min(limit, 500)) break;
    }
    return result(listed.join("\n"));
  });

  server.registerTool("repo_read_file", {
    description: "Read a workspace text file, optionally selecting an inclusive, 1-based line range. Reads at most the first 256 KiB.",
    inputSchema: { path: SafeRelPathSchema, startLine: positiveInteger.optional(), endLine: positiveInteger.optional() },
    annotations: READ_ONLY
  }, async ({ path: file, startLine = 1, endLine }) => {
    const workspace = access();
    if (endLine !== undefined && endLine < startLine) throw new Error("End line must be at or after start line.");
    const { text } = workspaceIo(() => readText(workspace, file));
    return result(scrub(text, true).split(/\r?\n/).slice(startLine - 1, endLine).join("\n"));
  });

  server.registerTool("repo_search", {
    description: "Search redacted workspace text for a case-sensitive literal. Returns JSON with path:line:text matches (default 50, maximum 200), truncated previews and result limits.",
    inputSchema: {
      query: shortText.refine((value) => !/[\r\n\0]/.test(value)), glob: shortText.refine((value) => !value.includes("\0")).optional(),
      limit: positiveInteger.optional()
    },
    annotations: READ_ONLY
  }, async ({ query, glob, limit = 50 }) => {
    const workspace = access();
    const matches: string[] = [];
    const candidates = await searchCandidates(workspace, glob);
    requireAttempt?.();
    let partial = false;
    // Reserve the full JSON envelope, including the notice, before sizing escaped matches.
    const budget = MAX_OUTPUT_BYTES - Buffer.byteLength(JSON.stringify({
      matches: [], truncated: true, notice: PARTIAL_SEARCH, limited: true
    }));
    let bytes = 0;
    const finish = (limited = false) => {
      requireAttempt?.();
      const payload = {
        matches, truncated: partial || candidates.truncated, notice: partial ? PARTIAL_SEARCH : undefined,
        limited: limited || undefined
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
    };
    const deadline = Date.now() + 5_000;
    for (const candidate of candidates.paths) {
      if (Date.now() > deadline) return finish(true);
      const relative = candidate.replace(/^\.\//, "");
      if (relative.includes("\\") || workspace.denied(relative)) continue;
      if (glob && !path.matchesGlob(glob.includes("/") ? relative : path.posix.basename(relative), glob)) continue;
      let preview: Awaited<ReturnType<typeof readTextAsync>>;
      try {
        preview = await readTextAsync(workspace, relative);
      } catch {
        continue;
      }
      partial ||= preview.truncated;
      const lines = scrub(preview.text, true).split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        if (!line.includes(query)) continue;
        const match = `${scrub(relative)}:${index + 1}:${line}`;
        const size = Buffer.byteLength(JSON.stringify(match)) + 1;
        if (size + bytes > budget) {
          const room = budget - bytes;
          const head = `${scrub(relative)}:${index + 1}:`;
          const clip = (candidate: string): string => {
            let lo = 0;
            let hi = candidate.length;
            while (lo < hi) {
              const mid = Math.ceil((lo + hi) / 2);
              const slice = candidate.slice(0, mid);
              if (Buffer.byteLength(JSON.stringify(slice)) + 1 <= room) lo = mid;
              else hi = mid - 1;
            }
            return candidate.slice(0, lo);
          };
          const pos = line.indexOf(query);
          const snippet = pos > 40 ? line.slice(Math.max(0, pos - 40)) : line;
          const prefix = clip(`${head}${snippet}`) || clip(match);
          if (prefix) matches.push(prefix);
          return finish(true);
        }
        matches.push(match);
        bytes += size;
        if (matches.length >= Math.min(limit, 200)) return finish(true);
      }
    }
    return finish();
  });

  server.registerTool("repo_git_status", {
    description: "Show workspace Git status, including untracked files.",
    inputSchema: {},
    annotations: READ_ONLY
  }, async () => {
    const workspace = access();
    const git = await repositoryGit(workspace.root, true);
    const status = await git(["status", "--porcelain=v1", "-uall", "-z", "--no-renames", "--ignore-submodules=all"], true);
    return result(status.split("\0").filter((entry) => entry && allowedGitPath(workspace, entry.slice(3))).join("\n"));
  });

  server.registerTool("repo_git_log", {
    description: "Show recent Git commit subjects (default 20, maximum 50).",
    inputSchema: { limit: positiveInteger.optional() },
    annotations: READ_ONLY
  }, async ({ limit = 20 }) => {
    const workspace = access();
    const git = await repositoryGit(workspace.root, false);
    return result(await git(["log", "--no-show-signature", "-n", String(Math.min(limit, 50)), "--oneline"]));
  });

  server.registerTool("repo_git_diff", {
    description: "Show unstaged Git changes, optionally scoped to a workspace-relative path.",
    inputSchema: { path: SafeRelPathSchema.optional() },
    annotations: READ_ONLY
  }, async ({ path: file }) => {
    const workspace = access();
    const scope = file ? [workspaceIo(() => workspace.checked(file, true).relative)] : [];
    const git = await repositoryGit(workspace.root, true);
    const diff = ["diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=all"];
    const changed = await git([...diff, "--name-only", "-z", "--", ...scope], true);
    const allowed: string[] = [];
    let length = 0;
    for (const relative of changed.split("\0")) {
      if (!relative || !allowedGitPath(workspace, relative)) continue;
      length += relative.length + 3;
      if (length > 12_000) break; // Leave room for Windows argument quoting and Git flags.
      allowed.push(relative);
    }
    requireAttempt?.();
    return result(allowed.length ? await git([...diff, "--src-prefix=a/", "--dst-prefix=b/", "--", ...allowed]) : "");
  });
}
