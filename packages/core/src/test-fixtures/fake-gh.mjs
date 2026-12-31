#!/usr/bin/env node
// Stands in for the GitHub CLI in tests: no network. FAKE_GH_FILE names a JSON scenario, calls go to <file>.log.
import fs from "node:fs";

const args = process.argv.slice(2);
const file = process.env.FAKE_GH_FILE;
const scenario = JSON.parse(fs.readFileSync(file, "utf8"));
const env = Object.fromEntries(["GH_PROMPT_DISABLED", "GH_NO_UPDATE_NOTIFIER", "NO_COLOR"].map((name) => [name, process.env[name]]));
const option = (name) => args[args.indexOf(name) + 1];
const stdin = args.includes("--body-file") ? fs.readFileSync(0, "utf8") : undefined;
fs.appendFileSync(`${file}.log`, `${JSON.stringify({ args, env, stdin })}\n`);

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (scenario.hang) setInterval(() => {}, 1000);
else if (args[0] === "auth") {
  const active = args.includes("--active");
  if (active && scenario.noActiveFlag) fail("unknown flag: --active");
  if (scenario.signedOut) fail("You are not logged into any GitHub hosts.");
  if (scenario.inactiveExpired && !active) fail("The token of another account is invalid.");
} else if (args[0] === "issue" && args[1] === "view") {
  const issue = scenario.issues?.[args[2]];
  if (!issue) fail("GraphQL: Could not resolve to an issue or pull request.");
  process.stdout.write(JSON.stringify(issue));
} else if (args[0] === "api" && args[1] === "graphql") {
  const result = args.includes("--slurp")
    ? scenario.reviewThreads ?? [{ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }]
    : scenario.githubEntities ?? { data: { repository: {} } };
  process.stdout.write(JSON.stringify(result));
} else if (args[0] === "pr" && args[1] === "checks") {
  process.stdout.write(JSON.stringify(scenario.checks ?? []));
  process.exitCode = scenario.checksExit ?? 0;
} else if (args[0] === "run" && args[1] === "view") {
  const log = scenario.logs?.[option("--job")];
  if (log === undefined || !args.includes("--log-failed")) fail("Missing failed job log.");
  process.stdout.write(log);
} else if (args[0] === "api" && scenario.api) {
  const body = scenario.api[args.at(-1)];
  if (body === undefined) fail("gh: Not Found (HTTP 404)");
  process.stdout.write(typeof body === "string" ? body : JSON.stringify(body));
} else if (args[0] === "api") {
  if (scenario.oldGh) fail("unknown flag: --slurp");
  // As gh does with --slurp: one array for each page.
  process.stdout.write(JSON.stringify(scenario.reviewComments ?? [[]]));
} else if (args[0] === "pr" && args[1] === "list") {
  const prs = scenario.prs ?? [];
  if (!args.includes("--head")) {
    process.stdout.write(JSON.stringify(prs));
  } else {
    const open = prs.filter((pr) => (pr.head ?? pr.headRefName) === option("--head") &&
      (!args.includes("--base") || (pr.base ?? pr.baseRefName ?? option("--base")) === option("--base")));
    process.stdout.write(JSON.stringify(open.map(({ number, url, isCrossRepository }) => ({ number, url, isCrossRepository }))));
  }
} else if (args[0] === "pr" && args[1] === "create") {
  if (scenario.createFails) fail("GraphQL: something went wrong");
  const number = 5 + (scenario.prs ?? []).length;
  // Like gh, the repository in the answer is the one asked for.
  const url = `https://github.com/${option("--repo").replace("github.com/", "")}/pull/${number}`;
  fs.writeFileSync(file, JSON.stringify({ ...scenario, prs: [...(scenario.prs ?? []), { number, url, head: option("--head") }] }));
  console.log(url);
} else fail(`unknown command: ${args.join(" ")}`);
