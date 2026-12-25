#!/usr/bin/env node
// Stands in for the GitHub CLI in tests: no network. FAKE_GH_FILE names a JSON scenario, calls go to <file>.log.
import fs from "node:fs";

const args = process.argv.slice(2);
const file = process.env.FAKE_GH_FILE;
const scenario = JSON.parse(fs.readFileSync(file, "utf8"));
const env = Object.fromEntries(["GH_PROMPT_DISABLED", "GH_NO_UPDATE_NOTIFIER", "NO_COLOR"].map((name) => [name, process.env[name]]));
fs.appendFileSync(`${file}.log`, `${JSON.stringify({ args, env })}\n`);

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
} else fail(`unknown command: ${args.join(" ")}`);
