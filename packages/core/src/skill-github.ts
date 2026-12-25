import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasSecret, scrubSecretsAndPii } from "./context-compiler.js";
import { runGh } from "./github.js";
import { ProcessError } from "./process-tree.js";
import { fileMode, readSkillDir, resolveInside, SKILL_LIMITS, type SkillPackage } from "./skill-package.js";

/**
 * Downloads one skill package from a github.com link. Everything GitHub answers is untrusted: the whole package is
 * listed and checked before a file is downloaded, and downloaded before a file is written. Nothing is run.
 */

export type SkillUrl = { owner: string; repo: string; refAndPath: string[]; kind: "file" | "folder" };

const PART = /^[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const MAX_RESPONSE = 4 * 1024 * 1024;
/** How many places a branch name with slashes may end. */
const MAX_REF_PARTS = 8;
/** Files and folders listed for one package. */
const MAX_ENTRIES = 100;
/** For everything one link may ask of GitHub. */
const DEADLINE_MS = 2 * 60_000;
const SIGN_IN = "For a private repository, or a higher limit, sign in with `gh auth login`.";
/**
 * Characters that show nothing or reorder what is shown, other than those that make up an emoji: control characters
 * but tab and line endings, line and paragraph separators, annotation marks, and what Unicode says to ignore.
 */
const HIDDEN = new RegExp(
  "(?!(?<=\\p{Emoji})[\\ufe0e\\ufe0f])" +
  "(?!(?<=\\p{Extended_Pictographic}[\\ufe0f\\u{1f3fb}-\\u{1f3ff}]?)\\u200d\\p{Extended_Pictographic})" +
  "[\\p{Default_Ignorable_Code_Point}\\0-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f\\u2028\\u2029\\ufff9-\\ufffb]", "gu");

const codeOf = (char: string) => char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
/** A name from the package, so that it cannot be read as a part of the message. */
const quote = (name: string) => JSON.stringify(name).replace(HIDDEN, (char) => `\\u{${codeOf(char)}}`);

export function parseSkillUrl(url: string): SkillUrl {
  const refuse = () => new Error("Give a link to a skill folder or its SKILL.md on https://github.com/.");
  let parsed: URL;
  let parts: string[];
  try {
    parsed = new URL(url.trim());
    parts = parsed.pathname.slice(1).replace(/\/$/, "").split("/").map(decodeURIComponent);
  } catch {
    throw refuse();
  }
  if (parsed.protocol !== "https:" || parsed.host !== "github.com" || parsed.username || parsed.password || parsed.search) throw refuse();
  const [owner, name, view, ...refAndPath] = parts;
  const repo = name?.replace(/\.git$/, "");
  if (!owner || !repo || ![owner, repo].every((part) => PART.test(part) && part !== "." && part !== "..")) throw refuse();
  if (refAndPath.some((part) => part === "" || /[/\\\u0000-\u001f]/.test(part))) throw refuse();
  if (view === undefined) return { owner, repo, refAndPath: [], kind: "folder" };
  if (view === "tree" && refAndPath.length > 0) return { owner, repo, refAndPath, kind: "folder" };
  if (view === "blob" && refAndPath.length > 1 && refAndPath.at(-1) === "SKILL.md") {
    return { owner, repo, refAndPath, kind: "file" };
  }
  throw refuse();
}

/** `status` is 0 when there was no answer from GitHub. */
class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

type Get = (apiPath: string, raw?: boolean) => Promise<string>;

async function readCapped(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_RESPONSE) throw new ApiError("GitHub's answer is too large for a skill.", response.status);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Asks without a sign-in first. The gh of this machine takes over when GitHub does not let that in. */
function apiClient(fetchImpl: typeof fetch, gh: typeof runGh): Get {
  const base = (process.env.ACP_GITHUB_API || "https://api.github.com").replace(/\/+$/, "");
  const deadline = Date.now() + DEADLINE_MS;
  let signedIn = false;

  /** The time the next request may take. */
  function timeLeft(most: number): number {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("GitHub took too long to send the skill.");
    return Math.min(most, left);
  }

  async function anonymous(apiPath: string, accept: string): Promise<string> {
    const signal = AbortSignal.timeout(timeLeft(30_000));
    let response: Response;
    let body: string;
    try {
      // Redirects are not followed: the answer must come from the host that was asked.
      response = await fetchImpl(`${base}/${apiPath}`, { headers: { accept, "user-agent": "quiver" }, redirect: "manual", signal });
      if (response.status >= 300 && response.status < 400) {
        throw new ApiError("The repository has moved; use its new link.", response.status);
      }
      body = await readCapped(response);
    } catch (err: unknown) {
      if (err instanceof ApiError) throw err;
      // fetch itself only says "fetch failed".
      const { message, cause } = err as Error & { cause?: { message?: string; code?: string } };
      throw new ApiError(`GitHub could not be reached: ${cause?.message || cause?.code || message}.`, 0);
    }
    if (response.ok) return body;
    if (response.status === 429 || (response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(body)))) {
      throw new ApiError(`GitHub's rate limit is used up; try again later. ${SIGN_IN}`, 429);
    }
    const reason = [404, 422].includes(response.status) ? "GitHub did not find it." : `GitHub answered with status ${response.status}.`;
    throw new ApiError([401, 403, 404].includes(response.status) ? `${reason} ${SIGN_IN}` : reason, response.status);
  }

  async function viaGh(apiPath: string, accept: string): Promise<string> {
    const timeoutMs = timeLeft(60_000);
    try {
      return await gh(["api", "--hostname", "github.com", "-H", `Accept: ${accept}`, apiPath], os.homedir(), { timeoutMs });
    } catch (err: unknown) {
      const said = err instanceof ProcessError ? err.stderr.trim() || err.reason : (err as Error).message;
      const status = err instanceof ProcessError ? Number(/HTTP (\d{3})/.exec(err.stderr)?.[1] ?? 0) : 0;
      if (status === 0) throw new ApiError(`gh failed: ${said}`, 0);
      if (status === 401) throw new ApiError(`The sign-in of gh is no longer valid. ${SIGN_IN}`, status);
      if (status === 404 || status === 422) throw new ApiError("GitHub did not find it.", status);
      if (status === 429 || (status === 403 && /rate limit/i.test(said))) {
        throw new ApiError("GitHub's rate limit for the account signed in to gh is used up; try again later.", 429);
      }
      throw new ApiError(status === 403
        ? "GitHub does not let the account signed in to gh read this repository (status 403)."
        : `GitHub answered gh with status ${status}.`, status);
    }
  }

  return async (apiPath, raw = false) => {
    const accept = raw ? "application/vnd.github.sha" : "application/vnd.github+json";
    if (signedIn) return viaGh(apiPath, accept);
    try {
      return await anonymous(apiPath, accept);
    } catch (err: unknown) {
      if (!(err instanceof ApiError && [0, 401, 403, 404, 429].includes(err.status))) throw err;
      try {
        const answer = await viaGh(apiPath, accept);
        signedIn = true;
        return answer;
      } catch (ghErr: unknown) {
        // What GitHub told a signed-in account is the real answer, with no word about signing in.
        if (ghErr instanceof ApiError && ghErr.status !== 0) throw ghErr;
        // No gh, or not signed in. Without a network, both ways are worth knowing.
        if (err.status === 0) throw new ApiError(`${err.message} ${(ghErr as Error).message}`, 0);
        throw err;
      }
    }
  };
}

/** A missing ref or path, which another split of the link may still find. */
const isMissing = (err: unknown) => err instanceof ApiError && (err.status === 404 || err.status === 422);

type TreeEntry = { path: string; mode: string; type: string; sha: string; size?: number };
type Wanted = { path: string; sha: string; size: number; executable: boolean };

async function readTree(get: Get, repo: string, sha: string): Promise<TreeEntry[]> {
  const { tree, truncated } = JSON.parse(await get(`${repo}/git/trees/${sha}`)) as { tree?: unknown; truncated?: boolean };
  if (truncated || !Array.isArray(tree)) throw new Error("GitHub did not list the whole folder.");
  return (tree as Partial<TreeEntry>[]).map((entry) => {
    if (typeof entry?.path !== "string" || typeof entry.sha !== "string" || !SHA.test(entry.sha)) {
      throw new Error("GitHub sent a folder listing that cannot be read.");
    }
    return entry as TreeEntry;
  });
}

/** The tree of `segments` under the commit, or null when there is no such folder. */
async function findFolder(get: Get, repo: string, commit: string, segments: string[]): Promise<TreeEntry[] | null> {
  let entries = await readTree(get, repo, commit);
  for (const segment of segments) {
    const found = entries.find((entry) => entry.path === segment);
    if (found?.mode !== "040000") return null;
    entries = await readTree(get, repo, found.sha);
  }
  return entries;
}

/** Tries every place the branch or tag name may end, shortest first, and pins it to a commit. */
async function locate(get: Get, repo: string, link: SkillUrl): Promise<{ commit: string; entries: TreeEntry[] }> {
  let refAndPath = link.refAndPath;
  if (refAndPath.length === 0) {
    const info = JSON.parse(await get(repo)) as { default_branch?: unknown };
    if (typeof info.default_branch !== "string") throw new Error("GitHub did not say what the default branch is.");
    refAndPath = [info.default_branch];
  }
  // A file link ends in SKILL.md, which is never part of the branch name.
  const parts = link.kind === "file" ? refAndPath.slice(0, -1) : refAndPath;
  let failure: unknown;
  for (let end = 1; end <= Math.min(parts.length, MAX_REF_PARTS); end++) {
    try {
      const commit = (await get(`${repo}/commits/${encodeURIComponent(parts.slice(0, end).join("/"))}`, true)).trim();
      if (!SHA.test(commit)) throw new Error("GitHub did not say which commit the link points at.");
      const entries = await findFolder(get, repo, commit, parts.slice(end));
      if (entries) return { commit, entries };
    } catch (err: unknown) {
      if (!isMissing(err)) throw err;
      failure = err;
    }
  }
  throw new Error(`The link does not lead to a folder on GitHub. ${(failure as Error | undefined)?.message ?? ""}`.trim());
}

/** Every file of the package, with names, kinds and sizes checked before any content is asked for. */
async function listFiles(get: Get, repo: string, link: SkillUrl, top: TreeEntry[], stagingDir: string): Promise<Wanted[]> {
  const files: Wanted[] = [];
  let total = 0;
  let listed = 0;
  async function walk(parts: string[], entries: TreeEntry[]): Promise<void> {
    listed += entries.length;
    if (listed > MAX_ENTRIES) throw new Error(`A skill can have at most ${MAX_ENTRIES} files and folders`);
    for (const entry of entries) {
      const at = [...parts, entry.path];
      const rel = at.join("/");
      const shown = quote(rel);
      if (entry.path.includes("/")) throw new Error(`Not a safe path inside the skill: ${shown}`);
      resolveInside(stagingDir, rel);
      if (at.length > SKILL_LIMITS.depth) throw new Error(`The skill is nested too deep: ${shown}`);
      if (entry.mode === "040000") {
        await walk(at, await readTree(get, repo, entry.sha));
        continue;
      }
      if (entry.mode === "120000") throw new Error(`A skill cannot contain a symlink: ${shown}`);
      if (entry.mode === "160000") throw new Error(`A skill cannot contain a submodule: ${shown}`);
      if (entry.type !== "blob") throw new Error(`A skill can only contain files and folders: ${shown}`);
      if (files.length >= SKILL_LIMITS.files) throw new Error(`A skill can have at most ${SKILL_LIMITS.files} files`);
      const limit = rel === "SKILL.md" ? SKILL_LIMITS.skillMd : SKILL_LIMITS.file;
      const size = entry.size;
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > limit) {
        throw new Error(`${shown} is larger than ${limit / 1024} KB`);
      }
      total += size;
      if (total > SKILL_LIMITS.total) throw new Error("A skill can be at most 1 MB");
      files.push({ path: rel, sha: entry.sha, size, executable: entry.mode === "100755" });
    }
  }
  await walk([], link.kind === "file" ? top.filter((entry) => entry.path === "SKILL.md" && entry.mode !== "040000") : top);
  if (!files.some((file) => file.path === "SKILL.md")) throw new Error("The link has no SKILL.md in that folder.");
  return files;
}

async function download(get: Get, repo: string, file: Wanted): Promise<Buffer> {
  const blob = JSON.parse(await get(`${repo}/git/blobs/${file.sha}`)) as { content?: unknown; encoding?: unknown };
  if (blob.encoding !== "base64" || typeof blob.content !== "string") throw new Error(`GitHub did not send ${quote(file.path)}.`);
  const content = Buffer.from(blob.content, "base64");
  if (content.length !== file.size) throw new Error(`${quote(file.path)} did not arrive with the size GitHub announced.`);
  return content;
}

function checkSecret(shown: string, text: string): void {
  if (hasSecret(text)) throw new Error(`${shown} holds what looks like a secret, such as a key or a password. Such a skill is not installed.`);
}

/** Refuses what the person who approves the skill could not see: text that would be masked, or that shows nothing. */
function checkVisible(shown: string, text: string): void {
  checkSecret(shown, text);
  // A mark at the very start only names the encoding.
  const hidden = text.replace(/^\ufeff/, " ").matchAll(HIDDEN).next().value;
  if (!hidden) return;
  const line = text.slice(0, hidden.index).split("\n").length;
  throw new Error(`${shown} has a character that cannot be seen: U+${codeOf(hidden[0])} on line ${line}. Such a skill is not installed.`);
}

function checkFile(file: { path: string; content: Buffer }): void {
  const shown = quote(file.path);
  checkVisible(`The file name ${shown}`, file.path);
  const text = file.content.toString("utf8");
  if (isUtf8(file.content)) checkVisible(shown, text);
  else if (file.path === "SKILL.md") throw new Error("SKILL.md is not UTF-8 text.");
  // Any bytes can turn up in a picture, but a secret can still be told from them.
  else checkSecret(shown, text);
}

/** `commit` is the one that the files came from. */
export async function fetchSkill(url: string, stagingDir: string,
  opts: { fetch?: typeof fetch; runGh?: typeof runGh } = {}): Promise<SkillPackage & { commit: string }> {
  const link = parseSkillUrl(url);
  const created = !fs.existsSync(stagingDir);
  await fs.promises.mkdir(stagingDir, { recursive: true });
  if ((await fs.promises.readdir(stagingDir)).length > 0) throw new Error("The staging folder is not empty.");
  try {
    const get = apiClient(opts.fetch ?? fetch, opts.runGh ?? runGh);
    const repo = `repos/${link.owner}/${link.repo}`;
    const { commit, entries } = await locate(get, repo, link);
    const files = await listFiles(get, repo, link, entries, stagingDir);
    const loaded: { path: string; content: Buffer; executable: boolean }[] = [];
    for (const file of files) loaded.push({ ...file, content: await download(get, repo, file) });
    loaded.forEach(checkFile);
    for (const file of loaded) {
      const target = resolveInside(stagingDir, file.path);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      // Two names that differ only in case are one file on some disks.
      await fs.promises.writeFile(target, file.content, { flag: "wx", mode: fileMode(file.executable) });
    }
    const pkg = await readSkillDir(stagingDir);
    // YAML escapes can write what the file itself does not show.
    checkVisible('The description in "SKILL.md"', pkg.description);
    return { ...pkg, hasScripts: pkg.hasScripts || files.some((file) => file.executable), commit };
  } catch (err: unknown) {
    try {
      if (created) await fs.promises.rm(stagingDir, { recursive: true, force: true });
      else {
        for (const entry of await fs.promises.readdir(stagingDir)) {
          await fs.promises.rm(path.join(stagingDir, entry), { recursive: true, force: true });
        }
      }
    } catch {
      // Why the download failed is what matters, and only that message is masked below.
    }
    // No cause: it would carry the unmasked text along.
    throw new Error(scrubSecretsAndPii((err as Error).message).text);
  }
}
