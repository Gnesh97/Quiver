import { OpenPullRequestSchema, DiffCommentSchema, GithubCheckSchema, GithubIssueSchema, GithubReviewCommentSchema, GithubReviewThreadsPageSchema, type GithubIssue } from "@acp/shared";
import { cleanOutsideText, clip } from "./issue-context.js";
import { childEnv, ProcessError, runProcess } from "./process-tree.js";

export type GithubStateName = "ready" | "gh_missing" | "signed_out" | "no_remote";
export interface GithubState {
  state: GithubStateName;
  /** owner/name of origin, when it is on github.com. */
  repo: string | null;
}

/** Runs the gh of this machine, with its own sign-in. Never through a shell. */
export async function runGh(args: string[], cwd: string, opts: { timeoutMs?: number; stdin?: string } = {}): Promise<string> {
  const env = childEnv({ GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" });
  const { stdout } = await runProcess(process.env.ACP_GH_BIN ?? "gh", args, { cwd, env, stdin: opts.stdin, timeoutMs: opts.timeoutMs ?? 60_000 });
  return stdout;
}

const REMOTE_RE = /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

/** owner/name of a github.com address, or null for any other. */
export function githubRepoOf(url: string): string | null {
  const match = REMOTE_RE.exec(url);
  return !match || [match[1], match[2]].some((part) => part === "." || part === "..") ? null : `${match[1]}/${match[2]}`;
}

/** Only the active account: an expired second one must not count. Older gh has no flag for that. */
async function authStatus(repoPath: string): Promise<void> {
  const args = ["auth", "status", "--hostname", "github.com"];
  try {
    await runGh([...args, "--active"], repoPath, { timeoutMs: 15_000 });
  } catch (err: unknown) {
    if (!(err instanceof ProcessError && err.stderr.includes("unknown flag: --active"))) throw err;
    await runGh(args, repoPath, { timeoutMs: 15_000 });
  }
}

export async function githubState(repoPath: string): Promise<GithubState> {
  const url = await runProcess("git", ["remote", "get-url", "origin"], { cwd: repoPath, timeoutMs: 15_000 })
    .then(({ stdout }) => stdout.trim(), () => "");
  const repo = githubRepoOf(url);
  if (!repo) return { state: "no_remote", repo: null };
  try {
    await authStatus(repoPath);
  } catch (err: unknown) {
    return { state: err instanceof ProcessError && err.reason === "ENOENT" ? "gh_missing" : "signed_out", repo };
  }
  return { state: "ready", repo };
}

/** `12`, `#12` or the URL of an issue of this very repository. */
export function parseIssueRef(input: string, repo: string): number {
  const text = input.trim();
  const prefix = `https://github.com/${repo}/issues/`;
  const digits = text.toLowerCase().startsWith(prefix.toLowerCase())
    ? text.slice(prefix.length).split(/[?#]/, 1)[0]!.replace(/\/$/, "")
    : text.replace(/^#/, "");
  const number = /^\d+$/.test(digits) ? Number(digits) : 0;
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`Enter an issue number or an issue link from ${repo}.`);
  return number;
}

interface RawIssue {
  url?: string;
  comments?: { author?: { login?: string } | null; authorAssociation?: string; body?: string }[];
}

export async function fetchIssue(repoPath: string, repo: string, number: number): Promise<GithubIssue> {
  const output = await runGh(["issue", "view", String(number), "--repo", `github.com/${repo}`, "--json", "number,title,body,state,url,author,comments"], repoPath);
  const raw = JSON.parse(output) as RawIssue;
  // gh shows a pull request for its number too.
  if (raw.url?.includes("/pull/")) throw new Error(`#${number} is a pull request, not an issue.`);
  return GithubIssueSchema.parse({
    ...raw,
    comments: (raw.comments ?? []).map((c) => ({ author: c.author?.login ?? "", authorAssociation: c.authorAssociation ?? "NONE", body: c.body ?? "" }))
  });
}

export interface OpenPullRequest extends PullRequest {
  title: string;
  body: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isCrossRepository: boolean;
}

export async function listOpenPullRequests(repoPath: string, repo: string): Promise<OpenPullRequest[]> {
  const fields = "number,title,url,body,headRefName,headRefOid,baseRefName,isCrossRepository";
  const output = await runGh(["pr", "list", "--repo", `github.com/${repo}`, "--state", "open", "--limit", "100",
    "--json", fields], repoPath);
  return OpenPullRequestSchema.array().parse(JSON.parse(output));
}

export interface PullRequest {
  number: number;
  url: string;
}

const PR_URL_RE = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/(\d+)/;

function pullRequestAt(text: string): PullRequest | null {
  const match = PR_URL_RE.exec(text);
  return match ? { url: match[0], number: Number(match[1]) } : null;
}

/**
 * The open pull request of a branch of this repository; one from a fork with the same branch name is not ours.
 * With `number`, only that one; without, only one into `base`.
 */
export async function findOpenPullRequest(repoPath: string, repo: string, branch: string, base: string,
  number?: number | null): Promise<PullRequest | null> {
  const output = await runGh(["pr", "list", "--repo", `github.com/${repo}`, "--head", branch, "--state", "open", ...(number ? [] : ["--base", base]),
    "--json", "number,url,isCrossRepository"], repoPath);
  const found = (JSON.parse(output) as { number?: number; url?: string; isCrossRepository?: boolean }[])
    .find((pr) => !pr.isCrossRepository && (!number || pr.number === number));
  return found ? pullRequestAt(found.url ?? "") : null;
}

export async function createDraftPullRequest(repoPath: string, repo: string,
  input: { base: string; head: string; title: string; body: string }): Promise<PullRequest> {
  const output = await runGh(["pr", "create", "--repo", `github.com/${repo}`, "--draft", "--base", input.base, "--head", input.head,
    "--title", input.title, "--body-file", "-"], repoPath, { stdin: input.body, timeoutMs: 120_000 });
  const created = pullRequestAt(output);
  if (!created) throw new Error("GitHub did not say where the pull request is.");
  return created;
}

export interface ReviewComment {
  id: string;
  path: string;
  line: number;
  startLine: number;
  body: string;
  author: string;
  authorAssociation: string;
  codeSnippet: string;
}

const MAX_COMMENT_CHARS = 4000;
const CUT = "\n[Cut here]";

/** Secrets masked and hidden characters removed, before it is stored or shown. */
function commentText(text: string): string {
  const cleaned = cleanOutsideText(text);
  return cleaned.length > MAX_COMMENT_CHARS ? clip(cleaned, MAX_COMMENT_CHARS - CUT.length) + CUT : cleaned;
}

export interface FailedCheck {
  name: string;
  url: string;
  log: string;
}

export async function fetchFailedChecks(repoPath: string, repo: string, pr: number, selectedNames?: string[]): Promise<FailedCheck[]> {
  const repository = ["--repo", `github.com/${repo}`];
  let output: string;
  try {
    output = await runGh(["pr", "checks", String(pr), ...repository, "--json", "name,bucket,link"], repoPath);
  } catch (err: unknown) {
    if (!(err instanceof ProcessError)) throw err;
    if (err.reason === "8") return [];
    if (err.reason !== "1" || !err.stdout.trim()) throw err;
    output = err.stdout;
  }

  const checks = GithubCheckSchema.array().parse(JSON.parse(output)).filter(({ bucket }) => bucket === "fail").slice(0, 5);
  const selected = selectedNames ? checks.filter(({ name }) => selectedNames.includes(name)) : checks;
  const failed: FailedCheck[] = [];
  for (const { name, link } of selected) {
    const job = /\/actions\/runs\/\d+\/job\/(\d+)(?:[?#].*)?$/.exec(link)?.[1];
    // A failed job's log can be unavailable while its workflow runs or after the log expires.
    const log = job ? await runGh(["run", "view", ...repository, "--job", job, "--log-failed"], repoPath).catch(() => "") : "";
    failed.push({ name, url: link, log: cleanOutsideText(log).slice(-6000).replace(/^[\uDC00-\uDFFF]/, "") });
  }
  return failed;
}

async function resolvedThreadIds(repoPath: string, repo: string, pr: number): Promise<Set<string>> {
  const [owner, name] = repo.split("/");
  const query = "query($owner:String!,$name:String!,$number:Int!,$endCursor:String){" +
    "repository(owner:$owner,name:$name){pullRequest(number:$number){" +
    "reviewThreads(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} " +
    "nodes{isResolved comments(first:1){nodes{fullDatabaseId}}}}}}}";
  const output = await runGh([
    "api", "graphql", "--hostname", "github.com", "--paginate", "--slurp",
    "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`
  ], repoPath);
  const pages = GithubReviewThreadsPageSchema.array().parse(JSON.parse(output));
  const ids = new Set<string>();
  for (const page of pages) {
    for (const thread of page.data.repository.pullRequest.reviewThreads.nodes) {
      const id = thread.comments.nodes[0]?.fullDatabaseId;
      if (thread.isResolved && id) ids.add(id);
    }
  }
  return ids;
}

/**
 * The line comments of a pull request that still point at a line, excluding replies and resolved threads. `outdated` counts
 * those that no longer do, or point at a removed one. A path that is not inside the repository is refused.
 */
export async function fetchReviewComments(repoPath: string, repo: string, pr: number): Promise<{ comments: ReviewComment[]; outdated: number; resolved: number }> {
  let output: string;
  try {
    // --slurp keeps the pages apart, whatever the version of gh does with them otherwise.
    output = await runGh(["api", "--hostname", "github.com", "--paginate", "--slurp", `repos/${repo}/pulls/${pr}/comments`], repoPath);
  } catch (err: unknown) {
    if (err instanceof ProcessError && err.stderr.includes("unknown flag: --slurp")) {
      throw new Error("Update the GitHub CLI to get review comments.");
    }
    throw err;
  }
  const resolvedIds = await resolvedThreadIds(repoPath, repo, pr);
  const comments: ReviewComment[] = [];
  let resolved = 0;
  let outdated = 0;
  // JSON numbers can round 64-bit IDs. Read the original decimal token for the join.
  const pages = JSON.parse(output, (key, value, context?: { source: string }) =>
    key === "id" && typeof value === "number" ? context?.source : value) as unknown[];
  for (const raw of GithubReviewCommentSchema.array().parse(pages.flat())) {
    if (raw.in_reply_to_id) continue;
    if (resolvedIds.has(raw.id)) {
      resolved++;
      continue;
    }
    // A comment on a removed line carries that line's number in the old file, which is another line now.
    if (raw.line === null || raw.side === "LEFT") {
      outdated++;
      continue;
    }
    // The path is put in front of the agent outside the untrusted block, so it must be nothing but a path.
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw.path) || !DiffCommentSchema.shape.filePath.safeParse(raw.path).success) continue;
    const startLine = Math.min((raw.start_side === "LEFT" ? null : raw.start_line) ?? raw.line, raw.line);
    // The hunk ends at the commented line. Removed rows are no lines of the new file, which the range counts.
    const hunk = raw.diff_hunk.split("\n").filter((text) => !/^(@@|-|\\)/.test(text));
    const body = commentText(raw.body);
    if (!body.trim()) continue;
    comments.push({
      id: raw.id, path: raw.path, line: raw.line, startLine, body,
      author: cleanOutsideText(raw.user?.login ?? "unknown").replace(/\s+/g, " "),
      authorAssociation: raw.author_association,
      codeSnippet: commentText(hunk.slice(-Math.min(raw.line - startLine + 1, 100)).join("\n"))
    });
  }
  return { comments, outdated, resolved };
}
