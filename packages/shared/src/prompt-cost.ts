import { TASK_PROFILES } from "./profiles.js";
import type { TaskProfileId } from "./schemas.js";

export const MAX_PROMPT_CHARS = 24_000;
/** What the task and its chosen skills may take; the rest stays free for what Quiver adds around them. */
export const SKILL_BUDGET_LIMIT = MAX_PROMPT_CHARS - 500;

/** A prompt's size on a command line: Windows' argv quoting can double backslashes and quotes. */
export function promptCost(text: string): number {
  return text.length + (text.match(/[\\"]/g)?.length ?? 0);
}

export function skillBudget(input: { profile: TaskProfileId; task: string; skills: { cost: number }[] }): {
  used: number;
  limit: number;
  over: boolean;
} {
  const used = input.skills.reduce((sum, skill) => sum + skill.cost, promptCost(TASK_PROFILES[input.profile].promptPrefix + input.task));
  return { used, limit: SKILL_BUDGET_LIMIT, over: used > SKILL_BUDGET_LIMIT };
}
