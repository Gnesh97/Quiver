import { modelName } from "./model-picker";
import type { RanWith, Task, TaskDenied, TaskFailure, BranchRebaseStatus, ChatMessage, PermissionMode, ProviderState, SkillScope, TaskStatus, skillBudget } from "@acp/shared";
import type { UpdateState } from "../../main/update-state";

const permissionModes = {
  ask: { label: "Ask", hint: "Read-only plan mode. No files are edited until you switch to Auto-edit or Full auto." },
  auto_edit: { label: "Auto-edit", hint: "Edits files automatically in the work folder." },
  full_auto: { label: "Full auto", hint: "Runs without asking in the work folder. Protected files and merge checks still apply." }
};

export function permissionModeLabel(mode: PermissionMode): string {
  return permissionModes[mode].label;
}

export function permissionModeHint(mode: PermissionMode): string {
  return permissionModes[mode].hint;
}

export const taskPresetCopy = {
  save: "Save as preset",
  name: "Preset name",
  apply: (name: string) => `Apply preset: ${name}`,
  taken: "A preset with this name exists. Saving replaces it.",
  skillsLeftOut: "Skills of another project were left out.",
  remove: (name: string) => `Delete preset: ${name}`
};

/** Every label for a state the daemon reports. Screens do not spell these out themselves. */
export type Tone = "working" | "attention" | "ready" | "failed" | "idle";

const TASK_STATUS: Record<TaskStatus, { label: string; tone: Tone }> = {
  queued: { label: "Waiting to start", tone: "idle" },
  running: { label: "Working", tone: "working" },
  needs_approval: { label: "Needs your approval", tone: "attention" },
  verifying: { label: "Running checks", tone: "working" },
  ready_to_merge: { label: "Ready to merge", tone: "ready" },
  done: { label: "Done", tone: "ready" },
  failed: { label: "Failed", tone: "failed" }
};

export function taskStatusLabel({ status, mergeQueuedAt }: Pick<Task, "status" | "mergeQueuedAt">, awaitingModel = false): { label: string; tone: Tone } {
  if (awaitingModel) return { label: "Waiting for a model", tone: "attention" };
  if (status === "ready_to_merge" && mergeQueuedAt) return { label: "In merge queue", tone: "idle" };
  return TASK_STATUS[status];
}

/** Why a task failed or is held back, with the files in the way. */
export function failureText({ failureReason, failureFiles, failureFileCount = 0 }: Partial<TaskFailure>): string | null {
  if (!failureReason) return null;
  if (!failureFiles?.length) return failureReason;
  const more = failureFileCount - failureFiles.length;
  return `${failureReason} Affected: ${failureFiles.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
}

export function deniedText({ target, reason, count }: TaskDenied): string {
  return `Blocked: ${target}${target.endsWith(".") ? "" : "."} ${reason}${count > 1 ? ` (+${count - 1} more)` : ""}`;
}

export function ranWithText({ provider, accountLabel, model }: Partial<RanWith>): string | null {
  return provider ? `${accountLabel ?? provider} · ${model ? modelName(model) : "default model"}` : null;
}

export function conflictWarning(status: BranchRebaseStatus | undefined, mainBranch: string): string | null {
  if (status?.status !== "conflict") return null;
  const count = status.conflictingFiles.length;
  return `Conflicts with ${mainBranch} in ${count} ${count === 1 ? "file" : "files"}`;
}

const SKILL_SCOPE: Record<SkillScope, string> = { project: "This project", global: "All projects", cli: "Your AI tools", builtin: "Built in" };

/** Where a skill lives, said the same way on every screen. */
export function skillScopeLabel(scope: SkillScope): string {
  return SKILL_SCOPE[scope];
}

type SkillBudget = ReturnType<typeof skillBudget>;

export function skillsSize({ used, limit }: SkillBudget): string {
  return `Skills and text: ${used.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} characters`;
}

/** The most skills the background service takes with one text. */
const MAX_SKILLS = 10;

/** Why the text cannot go out with the skills chosen for it. */
export function skillsProblem({ count, gone, budget }: { count: number; gone: string[]; budget: SkillBudget }): string | null {
  if (gone[0]) return `The skill ${gone[0]} can't be used any more. Remove it to continue.`;
  if (count > MAX_SKILLS) return `You can use up to ${MAX_SKILLS} skills at once. Remove ${count - MAX_SKILLS} to continue.`;
  return count > 0 && budget.over ? "Too long to send. Remove a skill or shorten the text." : null;
}

function timeLeft(until: string, now: number): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(until) - now) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 2 * 3600) return `${Math.ceil(seconds / 60)}m`;
  return seconds < 48 * 3600 ? `${Math.ceil(seconds / 3600)}h` : `${Math.ceil(seconds / 86400)}d`;
}

/** What the CLI last said about its own limits, or null when there is nothing current. */
export function limitText(account: ProviderState, now: number): string | null {
  // A daemon from an older app version sends no quota.
  const parts = (account.quota ?? []).flatMap((limit) => {
    // Without a reset time a report holds for the length of its window.
    const lasts = (limit.window === "weekly" ? 7 * 24 : 5) * 3600 * 1000;
    if ((limit.resetsAt ? Date.parse(limit.resetsAt) : Date.parse(limit.observedAt) + lasts) <= now) return [];
    const used = limit.status === "exhausted" ? "reached"
      : limit.usedRatio !== null ? `${Math.round(limit.usedRatio * 100)}% used`
      : limit.status === "warning" ? "almost used up" : null;
    if (!used) return [];
    const name = limit.window === "weekly" ? "Weekly" : "5-hour";
    return [`${name} limit ${used}${limit.resetsAt ? `, resets in ${timeLeft(limit.resetsAt, now)}` : ""}`];
  });
  return parts.join(" · ") || null;
}

export function accountUsageText(account: ProviderState, now: number): string {
  return limitText(account, now) ?? `${account.windowCount} of ${account.windowLimit} runs used in the current window`;
}

export function accountState(account: ProviderState, now: number): { label: string; tone: Tone } {
  if (!account.enabled) return { label: "Off", tone: "idle" };
  if (account.healthStatus === "healthy") return { label: "Ready", tone: "ready" };
  if (account.healthStatus === "unavailable") return { label: "Not available", tone: "failed" };
  if (account.healthStatus === "unknown") return { label: "Checking", tone: "idle" };
  return { label: account.cooldownUntil ? `Limit resets in ${timeLeft(account.cooldownUntil, now)}` : "Limit reached", tone: "attention" };
}

export function accountLabel(account: ProviderState, now: number): string {
  return `${account.label} · ${accountState(account, now).label}`;
}

export function quotaNoticeText(kind: "warning" | "pause"): string {
  return kind === "warning" ? "Selected account is running low on quota. Switch model?"
    : "Quota reached for the selected account. Choose a model to continue.";
}

export function handoffText(from: string, to: string, model?: string): string {
  return model ? `${from} reached its limit. ${to} is continuing with ${modelName(model)}.`
    : `${from} hit its usage limit. ${to} is continuing the task.`;
}

export function attachmentFailureText(count: number, outsideFolder = false): string {
  const message = count === 1 ? "Could not attach one item." : `Could not attach ${count} items.`;
  return outsideFolder ? message + ' Use "Attach folder" for folders outside the project.' : message;
}

export function chatMessageText({ role, content }: Pick<ChatMessage, "role" | "content">, accountLabels: Readonly<Record<string, string>>): string {
  if (role !== "system") return content;
  // Existing chats store the transition in a system message with account IDs and execution details.
  const match = /^Switched from ([\w-]+) \([^)]+\) to ([\w-]+) \(([^,]+), [^)]+\)\. (Account limit|Rate limit|Continuing after an account limit|CLI unavailable)\.$/.exec(content);
  if (!match) return content;
  const [, fromId, toId, model, reason] = match as RegExpMatchArray & [string, string, string, string, string];
  const from = accountLabels[fromId] ?? fromId;
  const to = accountLabels[toId] ?? toId;
  return reason === "CLI unavailable" ? `${from} became unavailable. ${to} is continuing with ${modelName(model)}.` : handoffText(from, to, model);
}

export function errorText(raw: string): { title: string; action: string; details: string } {
  if (/failed to fetch|websocket/i.test(raw)) {
    return { title: "The background service did not answer", action: "Restart the app. Running tasks are not affected.", details: raw };
  }
  // The background service words its own refusals for the person: what to fix is the message itself.
  const refusal = /^([\s\S]+) \(409\)$/.exec(raw)?.[1];
  if (refusal) return { title: "That can't be done yet", action: refusal, details: "" };
  return { title: "Something went wrong", action: "Try again. If it keeps happening, see the details.", details: raw };
}

/** The daemon words its plan warnings for developers; these say the same to the person reading the plan. */
export function planWarning(text: string): string {
  if (/^Steering .*resumes the session/.test(text)) return "A note you send while it runs stops it, then it carries on from where it was.";
  if (/^Steering .*Clean Handoff/.test(text)) return "A note you send while it runs stops it, then a fresh run takes over with your note.";
  if (text === "No healthy provider membership is available.") return "No AI account is ready.";
  return text.replace(/^Requested membership (\S+) is unavailable; (\S+) will be used\.$/, "$1 is not available, so $2 will be used.");
}

/** What deleting a task's changes leaves on GitHub. */
export function githubLeftovers(task: { prUrl: string | null; branchPushed: boolean }): string {
  if (task.prUrl) return " The branch on GitHub and the pull request stay.";
  return task.branchPushed ? " The branch on GitHub stays." : "";
}

/** One line about the app's own update, for the banner and the settings. */
export function updateText({ status, version, percent, problem }: UpdateState): string {
  if (status === "error" && problem === "install") return "The update could not be installed. Close Quiver and open it again.";
  if (status === "busy-deferred") return "Finish active work before restarting to update.";
  if (status === "downloading") return `Downloading version ${version} (${percent ?? 0}%)`;
  if (problem === "blocked") return `Version ${version} cannot be installed from here.`;
  if (status === "downloaded") return problem === "stop" ? "Quiver could not restart to update. Try again." : `Version ${version} is ready.`;
  if (status === "available" && problem === "download") return `The download of version ${version} did not finish.`;
  return `Version ${version} is available.`;
}

export function updateStatusText(state: UpdateState): string {
  if (state.problem === "check") return "Could not check for updates. Try again later.";
  if (state.status === "idle") return "Not checked yet.";
  if (state.status === "checking") return "Checking for updates...";
  if (state.status === "up-to-date") return "Quiver is up to date.";
  return updateText(state);
}
