import { describe, expect, it, vi } from "vitest";
import { githubEntityKey, MAX_GITHUB_ENTITY_REFS, type GithubEntityRef } from "@acp/shared";
import { createGithubEntityResolver } from "./github-entities.js";
import { ProcessError } from "./process-tree.js";

const cwd = "/workspace";
const repo = "team/project";
const base = "https://github.com/" + repo;
const issue = (number: number): GithubEntityRef => ({ kind: "issue", number });
const run = (id: number): GithubEntityRef => ({ kind: "run", id });

function batch(...items: unknown[]) {
  const repository = Object.fromEntries(items.map((item, index) => ["e" + index, item]));
  return JSON.stringify({ data: { repository } });
}

describe("createGithubEntityResolver", () => {
  it("batches by repository and maps states, checks and trusted URLs", async () => {
    const pr = { __typename: "PullRequest", state: "OPEN", title: "Change" };
    const ticket = { __typename: "Issue", state: "OPEN", title: "Report" };
    const runGh = vi.fn()
      .mockResolvedValueOnce(batch(
        { ...pr, isDraft: true, statusCheckRollup: { state: "PENDING" } },
        { ...pr, statusCheckRollup: { state: "SUCCESS" }, url: base + "/pull/2" },
        { ...pr, state: "MERGED", statusCheckRollup: { state: "FAILURE" } },
        { ...pr, state: "CLOSED", url: "https://github.com.invalid/pull/4" },
        ticket, { ...ticket, state: "CLOSED" }
      ))
      .mockResolvedValueOnce(batch(ticket));
    const refs: GithubEntityRef[] = [
      ...[1, 2, 3, 4].map(number => ({ kind: "pr" as const, number })),
      issue(5), issue(6), { kind: "issue", number: 5, repo: "team/other" }
    ];
    const result = await createGithubEntityResolver({ runGh }).resolve(cwd, repo, refs);
    expect(runGh).toHaveBeenCalledTimes(2);
    const [args, directory] = runGh.mock.calls[0]!;
    expect(directory).toBe(cwd);
    expect(args.slice(0, 7)).toEqual(["api", "graphql", "-f", "owner=team", "-f", "name=project", "-f"]);
    expect(args[7]).toContain("($owner: String!, $name: String!)");
    for (const [index, ref] of refs.slice(0, 6).entries()) {
      expect(args[7]).toContain(`e${index}: issueOrPullRequest(number: ${"number" in ref && ref.number})`);
    }
    expect(runGh.mock.calls[1]![0]).toContain("name=other");
    expect(result.available).toBe(true);
    expect(result.repo).toBe(repo);
    const summaries = refs.map(ref => result.entities[githubEntityKey(ref, repo)]!);
    expect(summaries.map(item => item.status)).toEqual(["draft", "open", "merged", "closed", "open", "closed", "open"]);
    expect(summaries.map(item => item.meta)).toEqual(["Checks running", "Checks passed", "Checks failed", null, null, null, null]);
    expect(summaries[3]!.url).toBe(base + "/pull/4");
    expect(summaries[4]!.url).toBe(base + "/issues/5");
  });

  it("caches partial failures and successes independently until exactly 60 seconds", async () => {
    let now = 0;
    const partialStdout = JSON.stringify({
      data: { repository: { e0: { __typename: "Issue", state: "OPEN" }, e1: null } },
      errors: [{ path: ["repository", "e1"], message: "Not found" }]
    });
    const runGh = vi.fn().mockRejectedValue(new ProcessError("api", "1", partialStdout, "Not found"));
    const resolver = createGithubEntityResolver({ runGh, now: () => now });
    const resolve = () => resolver.resolve(cwd, repo, [issue(1), issue(2)]);
    const first = await resolve();
    expect(first.entities[githubEntityKey(issue(1), repo)]!.status).toBe("open");
    expect(first.entities[githubEntityKey(issue(2), repo)]).toMatchObject({ status: "unknown", url: base + "/issues/2" });
    now = 59_999;
    expect(await resolve()).toEqual(first);
    expect(runGh).toHaveBeenCalledTimes(1);
    now++;
    await resolve();
    expect(runGh).toHaveBeenCalledTimes(2);
  });

  it("expires cached 404s and evicts the oldest entry", async () => {
    let now = 0;
    const runGh = vi.fn().mockRejectedValue(new ProcessError("api", "1", "", "HTTP 404"));
    const resolver = createGithubEntityResolver({ runGh, now: () => now, maxEntries: 2 });
    const resolve = (id: number) => resolver.resolve(cwd, repo, [run(id)]);
    const first = await resolve(1);
    expect(first.available).toBe(true);
    expect(first.entities[githubEntityKey(run(1), repo)]).toMatchObject({ status: "unknown", url: base + "/actions/runs/1" });
    now = 59_999;
    await resolve(1);
    expect(runGh).toHaveBeenCalledTimes(1);
    now++;
    await resolve(1);
    await resolve(2);
    await resolve(3);
    await resolve(2);
    await resolve(1);
    expect(runGh).toHaveBeenCalledTimes(5);
  });

  it("limits concurrent calls across requests and maps REST results", async () => {
    let active = 0;
    let peak = 0;
    const conclusions = ["success", "failure", "cancelled", "timed_out", "startup_failure", "action_required", null];
    const runGh = vi.fn(async (args: string[]) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      const path = args[1]!;
      if (path.includes("/releases/")) return JSON.stringify({ name: "Version", published_at: "2026-01-02T00:00:00Z" });
      if (path.includes("/commits/")) return JSON.stringify({
        commit: { message: "First line\nBody", author: { name: "Fallback" } }, author: { login: "author" }
      });
      const id = Number(path.split("/").at(-1));
      return JSON.stringify({ conclusion: conclusions[id - 1], status: "in_progress", name: "Build", display_title: id === 1 ? "" : "Test" });
    });
    const resolver = createGithubEntityResolver({ runGh });
    const release = { kind: "release", tag: "v/1+" } as const;
    const commit = { kind: "commit", sha: "ABCDEF123" } as const;
    const refs = conclusions.map((_, index) => run(index + 1));
    const [details, runs] = await Promise.all([
      resolver.resolve(cwd, repo, [release, commit]),
      resolver.resolve(cwd, repo, refs)
    ]);
    expect(peak).toBe(3);
    expect(runGh).toHaveBeenCalledWith(["api", "repos/team/project/releases/tags/v%2F1%2B"], cwd);
    expect(runGh).toHaveBeenCalledWith(["api", "repos/team/project/commits/abcdef123"], cwd);
    expect(runGh).toHaveBeenCalledWith(["api", "repos/team/project/actions/runs/1"], cwd);
    expect(details.entities[githubEntityKey(release, repo)]).toMatchObject({
      label: "v/1+", status: "published", title: "Version", meta: "2026-01-02"
    });
    expect(details.entities[githubEntityKey(commit, repo)]).toMatchObject({
      label: "abcdef1", status: "unknown", title: "First line", meta: "author"
    });
    const summaries = refs.map(ref => runs.entities[githubEntityKey(ref, repo)]!);
    expect(summaries.map(item => item.status)).toEqual(["success", "failure", "failure", "failure", "failure", "failure", "pending"]);
    expect(summaries[0]).toMatchObject({ label: "Run #1", title: "Build" });
    expect(summaries[1]).toMatchObject({ label: "Run #2", title: "Test" });
  });

  it("scrubs and collapses text before truncating", async () => {
    const ref = { kind: "commit", sha: "1234567" } as const;
    const runGh = vi.fn().mockResolvedValue(JSON.stringify({
      commit: { message: "  token=private   " + "x".repeat(150), author: { name: "a@example.org   " + "y".repeat(90) } }
    }));
    const { entities } = await createGithubEntityResolver({ runGh }).resolve(cwd, repo, [ref]);
    const summary = entities[githubEntityKey(ref, repo)]!;
    expect(summary.title).toBe(("token=[REDACTED_SECRET] " + "x".repeat(150)).slice(0, 120));
    expect(summary.meta).toBe(("[REDACTED_EMAIL] " + "y".repeat(90)).slice(0, 80));
  });

  it("preserves successful results alongside a cached offline fallback", async () => {
    const release = { kind: "release", tag: "v1" } as const;
    const runGh = vi.fn()
      .mockResolvedValueOnce(JSON.stringify({ name: "", html_url: "http://invalid.example/" }))
      .mockRejectedValueOnce(new ProcessError("api", "ENOENT"));
    const resolver = createGithubEntityResolver({ runGh });
    const refs = [release, run(1)];
    const result = await resolver.resolve(cwd, repo, refs);
    expect(result.available).toBe(false);
    expect(result.entities[githubEntityKey(release, repo)]).toMatchObject({
      title: "v1", status: "published", url: base + "/releases/tag/v1"
    });
    expect(result.entities[githubEntityKey(run(1), repo)]).toMatchObject({
      status: "unknown", url: base + "/actions/runs/1"
    });
    expect(await resolver.resolve(cwd, repo, refs)).toEqual(result);
    expect(runGh).toHaveBeenCalledTimes(2);
  });

  it.each([
    new ProcessError("api", "ENOENT"),
    new ProcessError("api", "1", "", "network unreachable"),
    new Error("HTTP 401: Bad credentials")
  ])("caches unavailable results for %s", async error => {
    let now = 0;
    const runGh = vi.fn().mockRejectedValue(error);
    const resolver = createGithubEntityResolver({ runGh, now: () => now });
    const resolve = () => resolver.resolve(cwd, repo, [issue(1), issue(2)]);
    const result = await resolve();
    expect(result.available).toBe(false);
    expect(result.entities[githubEntityKey(issue(1), repo)]).toMatchObject({ status: "unknown", url: base + "/issues/1" });
    expect(await resolve()).toEqual(result);
    expect(runGh).toHaveBeenCalledTimes(1);
    now = 60_000;
    await resolve();
    expect(runGh).toHaveBeenCalledTimes(2);
  });

  it("deduplicates before capping and skips missing repositories", async () => {
    const runGh = vi.fn().mockResolvedValue(batch());
    const resolver = createGithubEntityResolver({ runGh });
    const refs = Array.from({ length: 20 }, (_, index) => issue(index + 1));
    const result = await resolver.resolve(cwd, repo, [{ kind: "issue", number: 1, repo: repo.toUpperCase() }, ...refs]);
    expect(Object.keys(result.entities)).toEqual(refs.slice(0, MAX_GITHUB_ENTITY_REFS).map(ref => githubEntityKey(ref, repo)));
    expect(runGh).toHaveBeenCalledTimes(1);
    expect(runGh.mock.calls[0]![0][7]).not.toContain("number: 16)");
    const missing = await resolver.resolve(cwd, null, [issue(1)]);
    expect(missing.entities[githubEntityKey(issue(1), null)]).toMatchObject({ status: "unknown", url: null });
    expect(runGh).toHaveBeenCalledTimes(1);
  });
});
