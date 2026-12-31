import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchFailedChecks, fetchIssue, fetchReviewComments, githubState, parseIssueRef, runGh } from "./github.js";

const script = fileURLToPath(new URL("./test-fixtures/fake-gh.mjs", import.meta.url));
let dir: string;
let scenario: string;

/** Windows cannot start a script file by itself, so it gets an npm-style shim. */
function fakeGh(): string {
  if (process.platform !== "win32") return script;
  fs.copyFileSync(script, path.join(dir, "fake-gh.mjs"));
  const shim = path.join(dir, "gh.cmd");
  fs.writeFileSync(shim, `@node "%~dp0\\fake-gh.mjs" %*\r\n`);
  return shim;
}

const answer = (value: object) => fs.writeFileSync(scenario, JSON.stringify(value));
const calls = () => fs.readFileSync(`${scenario}.log`, "utf8").trim().split("\n")
  .map((line) => JSON.parse(line) as { args: string[]; env: Record<string, string> });
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-gh-"));
  scenario = path.join(dir, "scenario.json");
  answer({});
  git("init", "-q");
  vi.stubEnv("ACP_GH_BIN", fakeGh());
  vi.stubEnv("FAKE_GH_FILE", scenario);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("local gh", () => {
  it("skips resolved review threads across pages and counts outdated comments separately", async () => {
    const comment = { path: "src/app.ts", line: 3, body: "Fix this", user: null };
    const page = (fullDatabaseId: string, isResolved: boolean) => ({
      data: { repository: { pullRequest: { reviewThreads: {
        nodes: [{ isResolved, comments: { nodes: [{ fullDatabaseId }] } }]
      } } } }
    });
    answer({
      reviewComments: [[{ ...comment, id: 1 }, { ...comment, id: 3_000_000_000 }, { ...comment, id: 3, line: null }]],
      reviewThreads: [page("1", false), page("3000000000", true)]
    });
    expect(await fetchReviewComments(dir, "acme/app", 5)).toEqual({
      comments: [expect.objectContaining({ id: "1" })], resolved: 1, outdated: 1
    });
    const graphql = calls().find(({ args }) => args[1] === "graphql")!.args;
    expect(graphql).toContain("--paginate");
    expect(graphql.join(" ")).toContain("pageInfo");
    expect(graphql.join(" ")).toContain("nodes{fullDatabaseId}");
  });

  it("joins review comment IDs above JavaScript's safe integer range without rounding", async () => {
    const comment = (id: string) => `{"id":${id},"path":"src/app.ts","line":3,"body":"Fix this","user":null}`;
    answer({
      api: { "repos/acme/app/pulls/5/comments": `[[${comment("9007199254740992")},${comment("9007199254740993")}]]` },
      reviewThreads: [{ data: { repository: { pullRequest: { reviewThreads: {
        nodes: [{ isResolved: true, comments: { nodes: [{ fullDatabaseId: "9007199254740993" }] } }]
      } } } } }]
    });
    expect(await fetchReviewComments(dir, "acme/app", 5)).toEqual({
      comments: [expect.objectContaining({ id: "9007199254740992" })], resolved: 1, outdated: 0
    });
  });

  it("reads failed checks on exit 1 and keeps the last 6000 cleaned log characters", async () => {
    const link = "https://github.com/acme/app/actions/runs/42/job/73";
    const token = "ghp_" + "a".repeat(36);
    const lastLine = "Build failed";
    answer({
      checksExit: 1,
      checks: [{ name: "Build", bucket: "fail", link }],
      logs: { 73: "x".repeat(20_000) + "\r\n" + token + "\r\n" + lastLine }
    });
    const tail = "\n[REDACTED_SECRET]\n" + lastLine;
    expect(await fetchFailedChecks(dir, "acme/app", 5)).toEqual([
      { name: "Build", url: link, log: "x".repeat(6000 - tail.length) + tail }
    ]);
    expect(calls()[1]!.args).toEqual(expect.arrayContaining(["--job", "73", "--log-failed"]));
  });

  it("returns no failures for pending checks on exit 8", async () => {
    answer({ checksExit: 8, checks: [{ name: "Build", bucket: "pending", link: "" }] });
    expect(await fetchFailedChecks(dir, "acme/app", 5)).toEqual([]);
  });

  it("limits failures to five and skips log requests for other links", async () => {
    const link = "https://example.org/check";
    const failures = Array.from({ length: 6 }, (_, index) => ({ name: String(index), bucket: "fail", link }));
    answer({ checks: [{ name: "OK", bucket: "pass", link }, ...failures] });
    expect(await fetchFailedChecks(dir, "acme/app", 5)).toEqual(
      failures.slice(0, 5).map(({ name }) => ({ name, url: link, log: "" }))
    );
    expect(calls()).toHaveLength(1);
  });

  it("reads owner and name from https and ssh remotes", async () => {
    git("remote", "add", "origin", "https://github.com/acme/app.git");
    for (const url of ["https://github.com/acme/app.git", "https://user@github.com/acme/app", "git@github.com:acme/app.git", "ssh://git@github.com/acme/app.git"]) {
      git("remote", "set-url", "origin", url);
      expect(await githubState(dir), url).toEqual({ state: "ready", repo: "acme/app" });
    }
    for (const url of ["https://gitlab.com/acme/app.git", "https://github.com.evil.example/acme/app", "../elsewhere", "https://github.com/acme/.."]) {
      git("remote", "set-url", "origin", url);
      expect(await githubState(dir), url).toEqual({ state: "no_remote", repo: null });
    }
  });

  it("accepts a number, #number and a matching url", () => {
    for (const input of ["12", " #12 ", "https://github.com/acme/app/issues/12", "https://github.com/Acme/App/issues/12/",
      "https://github.com/acme/app/issues/12?notification_referrer_id=x", "https://github.com/acme/app/issues/12/#issuecomment-5"]) {
      expect(parseIssueRef(input, "acme/app"), input).toBe(12);
    }
  });

  it("refuses another repository", () => {
    expect(() => parseIssueRef("https://github.com/evil/app/issues/12", "acme/app")).toThrow(/acme\/app/);
    expect(() => parseIssueRef("https://github.com/acme/app2/issues/12", "acme/app")).toThrow();
    expect(() => parseIssueRef("https://github.com/acme/app/pull/12", "acme/app")).toThrow();
  });

  it("refuses a number with trailing text", () => {
    for (const input of ["12x", "#12 and more", "0", "", "https://github.com/acme/app/issues/12/../13", "99999999999999999999"]) {
      expect(() => parseIssueRef(input, "acme/app"), input).toThrow();
    }
  });

  it("reports a signed-out gh", async () => {
    git("remote", "add", "origin", "git@github.com:acme/app.git");
    answer({ signedOut: true });
    expect(await githubState(dir)).toEqual({ state: "signed_out", repo: "acme/app" });
  });

  it("asks only about the active account, also with a gh that does not know how", async () => {
    git("remote", "add", "origin", "git@github.com:acme/app.git");
    // An expired second account fails a plain "auth status".
    answer({ inactiveExpired: true });
    expect((await githubState(dir)).state).toBe("ready");
    answer({ noActiveFlag: true });
    expect((await githubState(dir)).state).toBe("ready");
    answer({ noActiveFlag: true, signedOut: true });
    expect((await githubState(dir)).state).toBe("signed_out");
  });

  it("reports a missing gh", async () => {
    git("remote", "add", "origin", "git@github.com:acme/app.git");
    vi.stubEnv("ACP_GH_BIN", path.join(dir, "no-such-gh.exe"));
    expect(await githubState(dir)).toEqual({ state: "gh_missing", repo: "acme/app" });
  });

  it("gives up on a gh that hangs", async () => {
    answer({ hang: true });
    await expect(runGh(["auth", "status"], dir, { timeoutMs: 500 })).rejects.toThrow(/timeout/);
  });

  it("passes arguments without a shell", async () => {
    const value = 'title"; rm -rf . & echo $(whoami)';
    await runGh(["auth", value], dir);
    expect(calls()).toEqual([{ args: ["auth", value], env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" } }]);
    expect(fs.existsSync(scenario)).toBe(true);
  });

  it("reads an issue and refuses a pull request behind the same number", async () => {
    const issue = { number: 12, title: "Crash", body: "It crashes.", state: "OPEN", url: "https://github.com/acme/app/issues/12",
      author: { login: "ann" }, comments: [{ author: { login: "bob" }, authorAssociation: "NONE", body: "Me too" }] };
    answer({ issues: { 12: issue, 13: { ...issue, number: 13, url: "https://github.com/acme/app/pull/13" } } });
    expect(await fetchIssue(dir, "acme/app", 12)).toEqual({
      number: 12, title: "Crash", body: "It crashes.", state: "OPEN", url: issue.url,
      comments: [{ author: "bob", authorAssociation: "NONE", body: "Me too" }]
    });
    expect(calls().at(-1)!.args).toEqual(["issue", "view", "12", "--repo", "github.com/acme/app", "--json", "number,title,body,state,url,author,comments"]);
    await expect(fetchIssue(dir, "acme/app", 13)).rejects.toThrow(/pull request/);
  });
});
