import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_DENY_PATHS, type ContextSummary } from "@acp/shared";
import { resolveExecutable } from "./process-tree.js";
import { matchDenyPath } from "./worktree-bootstrap.js";

const execFileAsync = promisify(execFile);
const MAX_FILE_BYTES = 256 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "dist"]);
const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"];
const REDACTIONS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_SECRET]"],
  // Before the e-mail pattern, which would take "password@host" for an address.
  [/(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^\/\s?#"'<>]+@/gi, "$1[REDACTED_SECRET]@"],
  [/(?<![\w.!#$%&'*+/=?^`{|}~-])[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]"],
  [/Bearer\s+[A-Za-z0-9._~+/=-]{16,}/g, "[REDACTED_SECRET]"],
  // Inside a word, only a run of lowercase letters is taken for a name ("task-management-guide");
  // a key pasted after one ("\\nsk-...") has digits or capitals.
  [/(?:(?<![a-z])sk-|sk-(?=[a-z_-]*[A-Z0-9]))[A-Za-z0-9_-]{16,}/g, "[REDACTED_SECRET]"],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, "[REDACTED_SECRET]"],
  [/github_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED_SECRET]"],
  [/AKIA[0-9A-Z]{16}/g, "[REDACTED_SECRET]"],
  [/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_SECRET]"],
  // The three parts are looked for once per word: trying again at every "eyJ" in it could take minutes.
  [/(?<![\w-])(?=[\w-]+\.[\w-]+\.[\w-])([\w-]*?)eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "$1[REDACTED_SECRET]"],
  // Last, so that a value masked above is not counted again. "token === x" and "token => x" are code.
  [/((?:password|passwd|token)=)(?![=>]|\[REDACTED)(?:"[^"\n]*"|'[^'\n]*'|[^\s&;,"'`]+)/gi, "$1[REDACTED_SECRET]"]
] as const;
const STOPWORDS = new Set([
  "the", "and", "for", "are", "with", "from", "this", "that", "these", "those", "was", "were", "have",
  "has", "had", "will", "would", "should", "could", "can", "not", "but", "into", "out", "about", "how",
  "what", "when", "where", "which", "who", "why", "all", "any", "you", "your", "our", "their", "its",
  "please", "fix", "add", "update", "implement", "inspect", "make", "use", "change", "create",
  "bir", "ile", "için", "veya", "ama", "ancak", "gibi", "kadar", "daha", "çok", "olan", "olarak",
  "bunu", "buna", "bunun", "şunu", "şimdi", "sonra", "önce", "nasıl", "neden", "hangi", "tüm", "her",
  "lütfen", "yap", "düzelt", "ekle", "güncelle", "değil", "ise"
]);

export function scrubSecretsAndPii(text: string): { text: string; maskedCount: number } {
  return scrub(text, true);
}

export function scrubSecretsOnly(text: string): { text: string; maskedCount: number } {
  return scrub(text, false);
}

function scrub(text: string, includeEmail: boolean): { text: string; maskedCount: number } {
  let maskedCount = 0;
  for (const [pattern, replacement] of REDACTIONS) {
    if (!includeEmail && replacement === "[REDACTED_EMAIL]") continue;
    text = text.replace(pattern, (_match, kept: unknown) => {
      maskedCount++;
      // "$1" is the part that stays, such as the name of the value. Without a group, the second argument is a number.
      return replacement.replace("$1", typeof kept === "string" ? kept : "");
    });
  }
  return { text, maskedCount };
}

/** Whether text holds something that must not leave this machine. Addresses are not counted: code is full of them. */
export function hasSecret(text: string): boolean {
  // "ssh://git@host" names the account every git server has.
  const plain = text.replace(/:\/\/git@/gi, "://");
  return REDACTIONS.some(([pattern, replacement]) => replacement !== "[REDACTED_EMAIL]" && plain.search(pattern) >= 0);
}

function mergedDenyPaths(denyPaths: string[] = []): string[] {
  return [...new Set([...DEFAULT_DENY_PATHS, ...denyPaths])];
}

export function isAllowedPath(rel: string, denyPaths: string[]): boolean {
  const parts = rel.split("/");
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return false;
  if (parts.some((part) => !part || part === ".." || part === "." || SKIP_DIRS.has(part.toLowerCase()))) return false;
  // Custom negations must not re-enable the default secret paths.
  return !matchDenyPath(rel, DEFAULT_DENY_PATHS) && !matchDenyPath(rel, denyPaths);
}

async function readTextFile(root: string, rel: string, denyPaths: string[]): Promise<string | null> {
  if (!isAllowedPath(rel, denyPaths)) return null;
  const file = path.join(root, rel);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    // Reject symlink ancestors as well as symlink files.
    if (path.relative(file, await fs.realpath(file)) !== "") return null;
    const content = await fs.readFile(file);
    if (content.length > MAX_FILE_BYTES || content.includes(0)) return null;
    return content.toString("utf8");
  } catch {
    return null;
  }
}

interface SearchOptions {
  maxFiles?: number;
  forceFallback?: boolean;
  maxVisitedFiles?: number;
  maxDepth?: number;
  timeoutMs?: number;
}

async function searchWithRipgrep(
  root: string, terms: string[], denyPaths: string[], maxFiles: number, timeoutMs: number
): Promise<string[] | null> {
  const args = [
    "--files-with-matches", "--no-messages", "--ignore-case", "--fixed-strings", "--null", "--no-config",
    "--hidden", "--no-follow", "--max-filesize", `${MAX_FILE_BYTES}`,
    ...[...SKIP_DIRS].flatMap((dir) => ["--iglob", `!**/${dir}/**`]),
    "--iglob", "!.env", "--iglob", "!*.pem", "--iglob", "!*.key",
    ...terms.flatMap((term) => ["-e", term]), "."
  ];
  try {
    const resolved = resolveExecutable("rg", args, { cwd: root });
    const { stdout } = await execFileAsync(resolved.command, resolved.args, {
      cwd: root, encoding: "utf8", shell: false, windowsHide: true, timeout: timeoutMs
    });
    const files: string[] = [];
    const candidates = new Set(stdout.split("\0").filter(Boolean).map((rel) => rel.replace(/\\/g, "/").replace(/^\.\//, "")));
    for (const rel of candidates) {
      if (files.length >= maxFiles) break;
      if (await readTextFile(root, rel, denyPaths) !== null) files.push(rel);
    }
    return files;
  } catch (error) {
    // rg exits with status 1 when the search succeeds without matches.
    return (error as { code?: unknown }).code === 1 ? [] : null;
  }
}

async function searchWithFallback(
  root: string, terms: string[], denyPaths: string[], opts: SearchOptions
): Promise<string[]> {
  const { maxFiles = 32, maxVisitedFiles = 2000, maxDepth = 8, timeoutMs = 1500 } = opts;
  const deadline = Date.now() + timeoutMs;
  const files: string[] = [];
  const needles = terms.map((term) => term.toLowerCase());
  let visited = 0;
  const exhausted = () => files.length >= maxFiles || visited >= maxVisitedFiles || Date.now() >= deadline;

  async function walk(relDir: string, depth: number): Promise<void> {
    if (depth > maxDepth || exhausted()) return;
    try {
      const dir = await fs.opendir(path.join(root, relDir));
      for await (const entry of dir) {
        if (exhausted()) return;
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isFile()) visited++;
        if (entry.isSymbolicLink() || !isAllowedPath(rel, denyPaths)) continue;
        if (entry.isDirectory()) {
          await walk(rel, depth + 1);
        } else if (entry.isFile()) {
          const text = await readTextFile(root, rel, denyPaths);
          if (Date.now() >= deadline) return;
          const lower = text?.toLowerCase();
          if (lower !== undefined && needles.some((term) => lower.includes(term))) files.push(rel);
        }
      }
    } catch {
      // Unreadable or concurrently removed directories are skipped.
    }
  }

  await walk("", 0);
  return files;
}

export async function searchRepoFiles(
  repoPath: string, terms: string[], denyPaths?: string[], opts: SearchOptions = {}
): Promise<{ files: string[]; usedRipgrep: boolean }> {
  const { maxFiles = 32, timeoutMs = 1500, forceFallback = false } = opts;
  const needles = [...new Set(terms.filter(Boolean))];
  if (!needles.length || maxFiles <= 0 || timeoutMs <= 0) return { files: [], usedRipgrep: false };
  const root = await fs.realpath(repoPath);
  const effectiveDenyPaths = mergedDenyPaths(denyPaths);
  if (!forceFallback) {
    const files = await searchWithRipgrep(root, needles, effectiveDenyPaths, maxFiles, timeoutMs);
    if (files !== null) return { files, usedRipgrep: true };
  }
  return { files: await searchWithFallback(root, needles, effectiveDenyPaths, opts), usedRipgrep: false };
}

function extractSearchTerms(prompt: string): string[] {
  const words = prompt.toLowerCase().replace(/\u0307/g, "").match(/[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu) ?? [];
  return [...new Set(words.filter((word) => word.length >= 3 && !STOPWORDS.has(word)))].slice(0, 8);
}

export async function compileContext(input: {
  repoPath: string; prompt: string; tokenBudget: number; denyPaths?: string[]; forceFallback?: boolean;
}): Promise<{ compiledText: string; files: string[]; summary: ContextSummary }> {
  const { repoPath, prompt, tokenBudget, denyPaths, forceFallback } = input;
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0) throw new RangeError("tokenBudget must be a positive integer");
  const root = await fs.realpath(repoPath);
  const effectiveDenyPaths = mergedDenyPaths(denyPaths);
  const instructions = new Map<string, string>();
  const dedupedInstructions: string[] = [];
  const seen = new Set<string>();
  for (const file of INSTRUCTION_FILES) {
    const text = await readTextFile(root, file, effectiveDenyPaths);
    if (text === null) continue;
    const normalized = text.replace(/\s+/g, " ").trim();
    if (seen.has(normalized)) dedupedInstructions.push(file);
    else {
      seen.add(normalized);
      instructions.set(file, text);
    }
  }

  const search = await searchRepoFiles(root, extractSearchTerms(prompt), denyPaths, { forceFallback });
  const candidates = [...instructions.keys(), ...search.files.filter((file) => !INSTRUCTION_FILES.includes(file))];
  const files: string[] = [];
  let compiledText = "";
  let secretsMasked = 0;
  const maxChars = tokenBudget * 4;
  for (const file of candidates) {
    const remaining = maxChars - compiledText.length;
    if (remaining <= 0) break;
    const header = scrubSecretsAndPii(`## ${file}\n`);
    if (header.text.length >= remaining) continue;
    const text = instructions.get(file) ?? await readTextFile(root, file, effectiveDenyPaths);
    if (text === null) continue;
    const scrubbed = scrubSecretsAndPii(text);
    compiledText += `${header.text}${scrubbed.text}\n\n`.slice(0, remaining);
    secretsMasked += header.maskedCount + scrubbed.maskedCount;
    files.push(file);
  }

  return {
    compiledText, files,
    summary: {
      filesIncluded: files.length, totalTokensEstimate: Math.ceil(compiledText.length / 4), budgetTokens: tokenBudget,
      secretsMasked, dedupedInstructions, usedRipgrep: search.usedRipgrep
    }
  };
}
