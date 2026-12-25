import { GithubIssueSchema, type GithubIssue } from "@acp/shared";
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
  const match = REMOTE_RE.exec(url);
  if (!match || [match[1], match[2]].some((part) => part === "." || part === "..")) return { state: "no_remote", repo: null };
  const repo = `${match[1]}/${match[2]}`;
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
