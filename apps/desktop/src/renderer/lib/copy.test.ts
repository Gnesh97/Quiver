import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as shared from "@acp/shared";
import { TASK_FAILURE_REASONS, type ProviderState } from "@acp/shared";
import { deniedText, permissionModeHint, permissionModeLabel } from "./copy";
import { queuedNoteProblem } from "./composer";
import { NOTIFICATION_TITLES, TEST_NOTIFICATION_TITLE } from "../../main/notifications";
import { failureText, ranWithText, accountLabel, accountUsageText, chatMessageText, conflictWarning, errorText, handoffText, taskStatusLabel, planWarning, limitText, githubLeftovers, quotaNoticeText, skillScopeLabel, skillsProblem, skillsSize } from "./copy";

const now = Date.parse("2026-01-01T00:00:00Z");
const account = (patch: Partial<ProviderState>) =>
  ({ label: "Codex", enabled: true, healthStatus: "healthy", cooldownUntil: null, ...patch }) as ProviderState;

it("names the refused command and reason and counts additional refusals", () => {
  expect(deniedText({ target: "git push", reason: "Permission refused", count: 1 }))
    .toBe("Blocked: git push. Permission refused");
  expect(deniedText({ target: "git clean.", reason: "Permission refused.", count: 3 }))
    .toBe("Blocked: git clean. Permission refused. (+2 more)");
});

const JARGON = /membership|worktree|dry[- ]run|\bsteer|daemon|\bdoom|evidence bundle|supersede|lead chat|direct run|cooldown/i;
// The scanner replaces the interpolated note with a space inside the quotes.
const STEERING_COPY = new Set(["Steer this worker...", "Steering...", 'Steered: " "']);
const hasJargon = (text: string) => !STEERING_COPY.has(text) && JARGON.test(text);
/** Attributes and object properties whose value a person reads. */
const SHOWN = new Set(["title", "placeholder", "aria-label", "label", "description", "submit", "text"]);

/** Text a person can read in this source. What sits inside <details> may use internal words. */
function textIn(source: string): string[] {
  const found: string[] = [];
  const strings = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node)) found.push(node.text);
    else if (ts.isTemplateExpression(node)) found.push([node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" "));
    else if (ts.isConditionalExpression(node)) { strings(node.whenTrue); strings(node.whenFalse); }
    else if (ts.isBinaryExpression(node)) strings(node.right);
    else if (ts.isParenthesizedExpression(node)) strings(node.expression);
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText() === "details") return;
    if (ts.isJsxText(node) && node.text.trim()) found.push(node.text.trim());
    else if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent)) strings(node.expression);
    else if ((ts.isJsxAttribute(node) || ts.isPropertyAssignment(node)) && SHOWN.has(node.name.getText().replaceAll('"', "")) && node.initializer) {
      strings(ts.isJsxExpression(node.initializer) && node.initializer.expression ? node.initializer.expression : node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("x.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  return found;
}

function visibleText(): { file: string; text: string }[] {
  const renderer = new URL("..", import.meta.url);
  const files = (readdirSync(renderer, { recursive: true }) as string[])
    .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"));
  const sources = [...files, "lib/composer.ts", "lib/approvals.ts", "lib/approval-text.ts", "lib/checks.ts",
    "lib/setup.ts", "lib/setup-helpers.ts", "lib/activity.ts", "lib/skills.ts", "lib/skills-view.ts",
    "lib/skill-install.ts", "lib/time.ts", "lib/live-clock.ts", "lib/attached-folders.ts", "lib/vault.ts",
    "lib/changed-file-kind.ts", "lib/diff-collapse.ts", "lib/diff-model.ts", "lib/accounts-summary.ts",
    "lib/entity-chips.ts", "lib/file-links.ts", "lib/active-workers.ts", "lib/path-shorten.ts", "lib/appearance.ts",
    "lib/igor-state.ts", "lib/igor-events.ts", "../../../../packages/shared/src/activity-lines.ts"];
  const out = sources.flatMap((file) => textIn(readFileSync(new URL(file.replaceAll("\\", "/"), renderer), "utf8")).map((text) => ({ file, text })));
  // copy.ts is the dictionary itself: every string it can return is read.
  const copy = readFileSync(new URL("lib/copy.ts", renderer), "utf8");
  for (const match of copy.matchAll(/(["`])((?:(?!\1).)*)\1/g)) if (match[2]!.includes(" ") && !match[2]!.startsWith("No healthy provider")) out.push({ file: "lib/copy.ts", text: match[2]!.replace(/\$\{[^}]*\}/g, "") });
  return out;
}


describe("shared activity lines", () => {
  it.each([
    ["Codex command", '{"type":"item.completed","item":{"type":"command_execution","command":"pwd","exit_code":0,"aggregated_output":"/project"}}', "stdout",
      [{ row: { kind: "command", text: "Ran pwd", ok: true, detail: "/project" } }]],
    ["Claude tool result", '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"call-1","content":"file contents"}]}}', "stdout",
      [{ result: { callId: "call-1", ok: true, detail: "file contents" } }]],
    ["Antigravity final response", '{"event":"result","result":{"status":"SUCCESS","response":" Done "}}', "stdout",
      [{ final: "Done" }]],
    ["broken JSON", '{"type":', "stdout", [{ raw: '{"type":', stderr: false }]],
    ["stderr", '{"type":"result","result":"Done"}', "stderr", [{ raw: '{"type":"result","result":"Done"}', stderr: true }]]
  ] as const)("parses %s through the shared package", (_name, line, stream, expected) => {
    expect(shared.parseActivityLine?.(line, stream)).toEqual(expected);
  });
});

describe("copy", () => {
  it("explains the text-only limit for queued drafts with saved options", () => {
    const message = queuedNoteProblem("queued", 1, true);
    expect(message).toMatch(/text only/i);
    expect(message).toMatch(/model.*skills/i);
    expect(message).not.toMatch(JARGON);
  });
  it("says what to do about a task that failed", () => {
    for (const reason of Object.values(TASK_FAILURE_REASONS)) expect(reason).not.toMatch(JARGON);
    expect(failureText({})).toBeNull();
    expect(failureText({ failureReason: "The worker finished without changing any files." }))
      .toBe("The worker finished without changing any files.");
    expect(failureText({ failureReason: "Commit them.", failureFiles: ["a.ts", "b.ts"], failureFileCount: 4 }))
      .toBe("Commit them. Affected: a.ts, b.ts and 2 more.");
    expect(ranWithText({})).toBeNull();
    expect(ranWithText({ provider: "codex-cli", accountLabel: "Codex Primary", model: "gpt-6.2-sol" })).toBe("Codex Primary · 6.2 Sol");
    expect(ranWithText({ provider: "codex-cli" })).toBe("codex-cli · default model");
  });

  it.each([
    ["ask", "Ask", "Read-only plan mode. No files are edited until you switch to Auto-edit or Full auto."],
    ["auto_edit", "Auto-edit", "Edits files automatically in the work folder."],
    ["full_auto", "Full auto", "Runs without asking in the work folder. Protected files and merge checks still apply."]
  ] as const)("explains %s in plain words", (mode, label, hint) => {
    expect(permissionModeLabel(mode)).toBe(label);
    expect(permissionModeHint(mode)).toBe(hint);
    expect(permissionModeLabel(mode)).not.toMatch(JARGON);
    expect(permissionModeHint(mode)).not.toMatch(JARGON);
  });

  it("names task states in plain words", () => {
    expect(taskStatusLabel({ status: "running", mergeQueuedAt: null })).toEqual({ label: "Working", tone: "working" });
    expect(taskStatusLabel({ status: "needs_approval", mergeQueuedAt: null })).toEqual({ label: "Needs your approval", tone: "attention" });
    expect(taskStatusLabel({ status: "verifying", mergeQueuedAt: null })).toEqual({ label: "Running checks", tone: "working" });
    expect(taskStatusLabel({ status: "ready_to_merge", mergeQueuedAt: null })).toEqual({ label: "Ready to merge", tone: "ready" });
  });

  it("labels a ready task waiting in the merge queue", () => {
    expect(taskStatusLabel({ status: "ready_to_merge", mergeQueuedAt: "2027-01-01T00:00:00Z" })).toEqual({ label: "In merge queue", tone: "idle" });
  });

  it("describes an account by what the user can do with it", () => {
    expect(accountLabel(account({}), now)).toBe("Codex · Ready");
    expect(accountLabel(account({ healthStatus: "cooldown", cooldownUntil: "2026-01-01T00:04:00Z" }), now)).toBe("Codex · Limit resets in 4m");
    expect(accountLabel(account({ healthStatus: "cooldown", cooldownUntil: "2026-01-01T00:00:40Z" }), now)).toBe("Codex · Limit resets in 40s");
    expect(accountLabel(account({ healthStatus: "unavailable" }), now)).toBe("Codex · Not available");
    expect(accountLabel(account({ enabled: false }), now)).toBe("Codex · Off");
  });

  it("says how full each window is", () => {
    const window = (patch: object) => ({ window: "five_hour", usedRatio: 0.9, resetsAt: "2026-01-01T00:40:00Z", status: "ok", observedAt: "2026-01-01T00:00:00Z", ...patch });
    const limits = (...quota: object[]) => limitText(account({ quota: quota as ProviderState["quota"] }), now);
    expect(limits(window({}))).toBe("5-hour limit 90% used, resets in 40m");
    expect(limits(window({}), window({ window: "weekly", usedRatio: 0.4, resetsAt: "2026-01-04T00:00:00Z" })))
      .toBe("5-hour limit 90% used, resets in 40m · Weekly limit 40% used, resets in 3d");
    expect(limits(window({ usedRatio: null, status: "exhausted", resetsAt: "2026-01-01T03:00:00Z" }))).toBe("5-hour limit reached, resets in 3h");
    expect(limits(window({ usedRatio: null, status: "warning", resetsAt: null }))).toBe("5-hour limit almost used up");
  });

  it("says nothing without data", () => {
    const window = { window: "five_hour", usedRatio: 0.9, resetsAt: "2025-12-31T23:00:00Z", status: "ok", observedAt: "2025-12-31T22:00:00Z" } as const;
    expect(limitText(account({ quota: [] }), now)).toBeNull();
    expect(limitText(account({ quota: undefined }), now)).toBeNull(); // an older daemon
    expect(limitText(account({ quota: [window] }), now)).toBeNull();
    expect(limitText(account({ quota: [{ ...window, resetsAt: null, observedAt: "2025-12-31T18:00:00Z" }] }), now)).toBeNull();
    expect(limitText(account({ quota: [{ ...window, resetsAt: null, usedRatio: null, observedAt: "2026-01-01T00:00:00Z" }] }), now)).toBeNull();
  });

  it("explains a switch between accounts", () => {
    expect(handoffText("Codex", "Claude")).toBe("Codex hit its usage limit. Claude is continuing the task.");
  });

  it("uses exact quota copy without guessed percentages", () => {
    expect(quotaNoticeText("warning")).toBe("Selected account is running low on quota. Switch model?");
    expect(quotaNoticeText("pause")).toBe("Quota reached for the selected account. Choose a model to continue.");
    const unknown = account({ quota: [], windowCount: 13, windowLimit: 60 });
    expect(accountUsageText(unknown, now)).toBe("13 of 60 runs used in the current window");
  });

  it("shows the actual accounts and model in a chat switch", () => {
    const content = "Switched from old (gpt-6.2-sol, high) to next (claude-sonnet-5-6, medium). Account limit.";
    const labels = { old: "Codex Primary", next: "Claude Primary" };
    expect(chatMessageText({ role: "system", content }, labels)).toBe("Codex Primary reached its limit. Claude Primary is continuing with Claude Sonnet 5.6.");
    expect(chatMessageText({ role: "user", content }, labels)).toBe(content);
  });

  it("keeps the raw text of an unknown error in the details", () => {
    expect(errorText("EBOOM at x (500)")).toEqual({ title: "Something went wrong", action: "Try again. If it keeps happening, see the details.", details: "EBOOM at x (500)" });
  });

  it("shows a refusal of the background service as it is, without details", () => {
    expect(errorText("Fix a.\nThen b. (409)")).toEqual({ title: "That can't be done yet", action: "Fix a.\nThen b.", details: "" });
  });

  it("says what to do when the background service cannot be reached", () => {
    expect(errorText("Failed to fetch").title).toBe("The background service did not answer");
  });

  it("rewords the plan warnings of the background service", () => {
    expect(planWarning("Steering stops the run and resumes the session.")).not.toMatch(/steer/i);
    expect(planWarning("Steering stops the run and starts a Clean Handoff.")).not.toMatch(/steer|handoff/i);
    expect(planWarning("Requested membership a is unavailable; b will be used.")).toBe("a is not available, so b will be used.");
    expect(planWarning("Something else.")).toBe("Something else.");
  });

  it("words a conflict by the number of files", () => {
    const status = (kind: "up_to_date" | "behind_clean" | "conflict", conflictingFiles: string[] = []) =>
      ({ status: kind, ahead: 1, behind: 1, conflictingFiles });
    expect(conflictWarning(undefined, "main")).toBeNull();
    expect(conflictWarning(status("up_to_date"), "main")).toBeNull();
    expect(conflictWarning(status("behind_clean"), "main")).toBeNull();
    expect(conflictWarning(status("conflict", ["a"]), "main")).toBe("Conflicts with main in 1 file");
    expect(conflictWarning(status("conflict", ["a", "b"]), "trunk")).toBe("Conflicts with trunk in 2 files");
  });

  it("names where a skill lives in plain words", () => {
    expect((["project", "global", "cli", "builtin"] as const).map(skillScopeLabel)).toEqual(["This project", "All projects", "Your AI tools", "Built in"]);
  });

  it("says why chosen skills cannot be sent", () => {
    const fits = { used: 12_300, limit: 23_500, over: false };
    expect(skillsProblem({ count: 10, gone: [], budget: fits })).toBeNull();
    expect(skillsProblem({ count: 11, gone: [], budget: fits })).toBe("You can use up to 10 skills at once. Remove 1 to continue.");
    expect(skillsProblem({ count: 1, gone: ["notes"], budget: fits })).toBe("The skill notes can't be used any more. Remove it to continue.");
    expect(skillsProblem({ count: 1, gone: [], budget: { ...fits, over: true } })).toBe("Too long to send. Remove a skill or shorten the text.");
    expect(skillsSize(fits)).toBe("Skills and text: 12,300 of 23,500 characters");
  });

  it("shows no internal jargon in user-visible text", () => {
    const hits = visibleText().filter(({ text }) => hasJargon(text)).map(({ file, text }) => `${file}: ${text}`);
    expect(hits).toEqual([]);
  });

  it("allows only the approved steering copy", () => {
    const source = 'const note = { text: `Steered: "${summary}"` }; <button aria-label="Steering..." title="Steer this worker..." />;';
    const approved = textIn(source);
    expect(approved).toEqual(['Steered: " "', "Steering...", "Steer this worker..."]);
    expect(approved.filter(hasJargon)).toEqual([]);
  });

  it.each(["Steer another worker", "Currently steering...", "Steering... daemon", "Steered: another status"])(
    "still rejects unapproved copy %s", (text) => expect(hasJargon(text)).toBe(true)
  );

  it("shows no internal jargon in notification titles", () => {
    for (const title of [...Object.values(NOTIFICATION_TITLES), TEST_NOTIFICATION_TITLE]) {
      expect(title).not.toMatch(JARGON);
    }
  });

  it("reads JSX text, visible attributes and label properties", () => {
    const source = `const a = { label: "Steering" }; <p title="the daemon">membership<details>worktree</details>{busy ? "dry-run" : null}</p>;`;
    expect(textIn(source)).toEqual(["Steering", "the daemon", "membership", "dry-run"]);
  });
});

describe("what deleting a task leaves on GitHub", () => {
  it("names the branch also when no pull request was opened", () => {
    expect(githubLeftovers({ prUrl: null, branchPushed: false })).toBe("");
    expect(githubLeftovers({ prUrl: null, branchPushed: true })).toBe(" The branch on GitHub stays.");
    expect(githubLeftovers({ prUrl: "https://github.com/a/b/pull/1", branchPushed: true })).toContain("pull request");
  });
});
