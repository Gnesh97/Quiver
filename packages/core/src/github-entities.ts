import {
  githubEntityKey,
  MAX_GITHUB_ENTITY_REFS,
  type GithubEntityRef,
  type GithubEntityStatus,
  type GithubEntitySummary,
  type ResolveGithubEntitiesResponse
} from "@acp/shared";
import { runGh } from "./github.js";
import { ProcessError } from "./process-tree.js";
import { scrubSecretsAndPii } from "./context-compiler.js";

export interface GithubEntityResolverDeps {
  runGh?: typeof runGh;
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
}

export interface GithubEntityResolver {
  resolve(cwd: string, defaultRepo: string | null, refs: readonly GithubEntityRef[]): Promise<ResolveGithubEntitiesResponse>;
}

type NumberedRef = Extract<GithubEntityRef, { kind: "pr" | "issue" }>;
type RestRef = Exclude<GithubEntityRef, NumberedRef>;
type Entry = { summary: GithubEntitySummary; available: boolean; expiresAt: number };

interface GraphItem {
  __typename: string;
  title?: string;
  url?: string;
  state?: string;
  isDraft?: boolean;
  statusCheckRollup?: { state: string } | null;
}

interface GraphResponse {
  data?: { repository?: Record<string, GraphItem | null> };
  errors?: { path?: string[]; message?: string }[];
}

interface RestResponse {
  html_url?: string;
  name?: string;
  published_at?: string;
  conclusion?: string;
  status?: string;
  display_title?: string;
  author?: { login?: string };
  commit?: { message?: string; author?: { name?: string } };
}

function fallback(ref: GithubEntityRef, key: string, repo: string | null): GithubEntitySummary {
  const [label, path] = ((): [string, string] => {
    switch (ref.kind) {
      case "pr": return [`#${ref.number}`, `pull/${ref.number}`];
      case "issue": return [`#${ref.number}`, `issues/${ref.number}`];
      case "release": return [ref.tag, `releases/tag/${encodeURIComponent(ref.tag)}`];
      case "run": return [`Run #${ref.id}`, `actions/runs/${ref.id}`];
      case "commit": return [ref.sha.slice(0, 7).toLowerCase(), `commit/${ref.sha.toLowerCase()}`];
    }
  })();
  return {
    key, kind: ref.kind, label, status: "unknown", title: null, meta: null,
    url: repo ? `https://github.com/${repo}/${path}` : null
  };
}

function clean(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  return scrubSecretsAndPii(value).text.replace(/\s+/g, " ").trim().slice(0, limit) || null;
}

function summarize(
  base: GithubEntitySummary, status: GithubEntityStatus, url?: string, title?: string, meta?: string
): GithubEntitySummary {
  return {
    ...base, status, title: clean(title, 120), meta: clean(meta, 80),
    url: typeof url === "string" && url.startsWith("https://github.com/") ? url : base.url
  };
}

function checks(state?: string): string | undefined {
  switch (state) {
    case "SUCCESS": return "Checks passed";
    case "ERROR":
    case "FAILURE": return "Checks failed";
    case "EXPECTED":
    case "PENDING": return "Checks running";
  }
}

function graphSummary(base: GithubEntitySummary, item?: GraphItem | null): GithubEntitySummary {
  const pr = base.kind === "pr";
  if (!item || item.__typename !== (pr ? "PullRequest" : "Issue")) return base;
  let status: GithubEntityStatus = "unknown";
  if (pr && item.isDraft) status = "draft";
  else if (pr && item.state === "MERGED") status = "merged";
  else if (item.state === "CLOSED") status = "closed";
  else if (item.state === "OPEN") status = "open";
  return summarize(base, status, item.url, item.title, pr ? checks(item.statusCheckRollup?.state) : undefined);
}

function graphArgs(repo: string, refs: readonly NumberedRef[]): string[] {
  const [owner, name] = repo.split("/");
  const fields = refs.map((ref, index) => `
    e${index}: issueOrPullRequest(number: ${ref.number}) {
      __typename
      ... on PullRequest { number title state isDraft url statusCheckRollup { state } }
      ... on Issue { number title state url }
    }`);
  const query = `query($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) { ${fields.join("\n")} }
  }`;
  return ["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `query=${query}`];
}

function restPath(ref: RestRef): string {
  switch (ref.kind) {
    case "release": return "releases/tags/" + encodeURIComponent(ref.tag);
    case "run": return "actions/runs/" + ref.id;
    case "commit": return "commits/" + ref.sha.toLowerCase();
  }
}

function runStatus(state?: string): GithubEntityStatus {
  if (state === "success") return "success";
  if (state && ["failure", "cancelled", "timed_out", "startup_failure", "action_required"].includes(state)) {
    return "failure";
  }
  return "pending";
}

function restSummary(base: GithubEntitySummary, data: RestResponse): GithubEntitySummary {
  switch (base.kind) {
    case "release":
      return summarize(base, "published", data.html_url, data.name || base.label, data.published_at?.slice(0, 10));
    case "run":
      return summarize(base, runStatus(data.conclusion || data.status), data.html_url, data.display_title || data.name);
    case "commit":
      return summarize(base, "unknown", data.html_url, data.commit?.message?.split(/[\r\n]/, 1)[0],
        data.author?.login || data.commit?.author?.name);
    default: return base;
  }
}

function unavailable(error: unknown): boolean {
  const reason = error instanceof ProcessError ? error.reason : "";
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const message = `${reason} ${code ?? ""} ${String(error)}`;
  if (/\b404\b/.test(message)) return false;
  return /\b(?:ENOENT|ENOTFOUND|EAI_AGAIN|E(?:CONN|NET|HOST)\w+|ETIMEDOUT|timeout|offline|401)\b/i.test(message)
    || /network (?:is )?unreachable|no such host|dial tcp|connection (?:refused|reset|timed out)|could not resolve host/i.test(message)
    || /bad credentials|unauthenticated|unauthorized|authentication (?:failed|required)|not (?:logged|signed) in|signed out|auth login|invalid token|token expired/i.test(message);
}

// Share the three slots across overlapping resolve calls, including GraphQL.
function limitCalls(exec: typeof runGh) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (args: string[], cwd: string) => {
    if (active >= 3) await new Promise<void>(resume => waiting.push(resume));
    else active++;
    try {
      return await exec(args, cwd);
    } finally {
      // Transfer the occupied slot directly to the next waiter.
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

export function createGithubEntityResolver(deps: GithubEntityResolverDeps = {}): GithubEntityResolver {
  const exec = limitCalls(deps.runGh ?? runGh);
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? 60_000;
  const maxEntries = deps.maxEntries ?? 500;
  const cache = new Map<string, Entry>();

  function remember(summary: GithubEntitySummary, available: boolean): Entry {
    const entry = { summary, available, expiresAt: now() + ttlMs };
    cache.delete(summary.key);
    cache.set(summary.key, entry);
    if (cache.size > maxEntries) cache.delete(cache.keys().next().value!);
    return entry;
  }

  async function resolveBatch(cwd: string, repo: string, refs: NumberedRef[]): Promise<Entry[]> {
    const bases = refs.map(ref => fallback(ref, githubEntityKey(ref, repo), repo));
    const applyResponse = (response: GraphResponse): Entry[] => {
      const errors = response.errors ?? [];
      const available = !errors.some(error => unavailable(error.message));
      return bases.map((base, index) => {
        const alias = "e" + index;
        const failed = errors.some(error => !error.path?.[1] || error.path[1] === alias);
        const item = failed ? null : response.data?.repository?.[alias];
        return remember(graphSummary(base, item), available);
      });
    };
    try {
      return applyResponse(JSON.parse(await exec(graphArgs(repo, refs), cwd)) as GraphResponse);
    } catch (error) {
      if (error instanceof ProcessError && error.stdout.trim()) {
        try {
          const partial = JSON.parse(error.stdout) as GraphResponse;
          if (partial && typeof partial === "object" && (partial.data || partial.errors)) {
            return applyResponse(partial);
          }
        } catch {
          // Non-JSON stdout falls back to the whole-batch error path below.
        }
      }
      return bases.map(base => remember(base, !unavailable(error)));
    }
  }

  async function resolveRest(cwd: string, repo: string, ref: RestRef): Promise<Entry> {
    if (ref.kind === "release" && scrubSecretsAndPii(ref.tag).maskedCount > 0) {
      const key = githubEntityKey(ref, repo);
      return remember({
        key,
        kind: "release",
        label: "Release",
        title: null,
        status: "unknown",
        url: null,
        meta: null
      }, true);
    }
    const base = fallback(ref, githubEntityKey(ref, repo), repo);
    try {
      const data: RestResponse = JSON.parse(await exec(["api", `repos/${repo}/${restPath(ref)}`], cwd));
      return remember(restSummary(base, data), true);
    } catch (error) {
      return remember(base, !unavailable(error));
    }
  }

  return {
    async resolve(cwd, defaultRepo, refs) {
      const entries = new Map<string, Entry>();
      const groups = new Map<string, { repo: string; refs: NumberedRef[] }>();
      const pending: Promise<Entry[]>[] = [];
      const seen = new Set<string>();
      for (const ref of refs) {
        if (seen.size >= MAX_GITHUB_ENTITY_REFS) break;
        const key = githubEntityKey(ref, defaultRepo);
        if (seen.has(key)) continue;
        seen.add(key);
        const repo = (ref.repo ?? defaultRepo)?.trim() || null;
        const cached = cache.get(key);
        if (cached && cached.expiresAt > now()) {
          entries.set(key, cached);
        } else if (!repo) {
          entries.set(key, remember(fallback(ref, key, null), true));
        } else if (ref.kind === "pr" || ref.kind === "issue") {
          const group = groups.get(repo.toLowerCase()) ?? { repo, refs: [] };
          group.refs.push(ref);
          groups.set(repo.toLowerCase(), group);
        } else {
          pending.push(resolveRest(cwd, repo, ref).then(entry => [entry]));
        }
      }
      for (const group of groups.values()) pending.push(resolveBatch(cwd, group.repo, group.refs));
      for (const entry of (await Promise.all(pending)).flat()) entries.set(entry.summary.key, entry);
      const results = Array.from(seen, key => entries.get(key)!);
      return {
        repo: defaultRepo,
        available: results.every(entry => entry.available),
        entities: Object.fromEntries(results.map(({ summary }) => [summary.key, { ...summary }]))
      };
    }
  };
}
