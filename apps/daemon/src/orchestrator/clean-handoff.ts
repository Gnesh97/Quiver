import { MAX_PROMPT_CHARS, promptCost } from "@acp/shared";
import { clampCliPrompt } from "./verification-gate.js";

const MAX_DIFF_BYTES = 12 * 1024;
const MAX_TAIL_LINES = 25;
// The prompt travels as a CLI argument; Windows caps the whole command line near 32k characters.
const MAX_TAIL_LINE_CHARS = 400;

export interface CleanHandoffInput {
  originalPrompt: string;
  diff: string;
  recentLines: string[];
  reason: string;
  /** The notes of the user, oldest first. */
  steering?: string[];
  constraints?: string;
  /** The full text of the skills the user chose, and the list of the others; each brings its own heading. */
  chosenSkills?: string;
  catalog?: string;
  skills?: string;
  /** Room that the caller needs after the chosen skills; the reason and older notes give up at most half of theirs for it. */
  reserve?: number;
  /** CLI hints and attachment arguments that also count against the prompt limit. */
  overhead?: number;
}

/** Room for the headings around the parts, and for the mark that a cut leaves. */
const HEADINGS = 200;
export const CUT_MARK = 60;

/** What is left for the text before `chosen`, so that the cut at the end of a prompt cannot reach into it. */
export const roomBefore = (chosen: string): number => Math.max(0, MAX_PROMPT_CHARS - HEADINGS - CUT_MARK - promptCost(chosen));

/** `text` cut to `room`, with the mark of the cut inside it. */
export const fit = (text: string, room: number): string =>
  promptCost(text) <= room ? text : clampCliPrompt(text, room - CUT_MARK);

/** Keep the latest instruction whole before allocating space to the task and older notes. */
function fitBefore(input: CleanHandoffInput): { task: string; reason: string; notes: string[] } {
  const newest = input.steering?.at(-1) ?? "";
  let older = input.steering?.slice(0, -1) ?? [];
  const room = Math.max(0, roomBefore(input.chosenSkills ?? "") - promptCost(newest) - (input.overhead ?? 0));
  const reasonRoom = newest ? Math.min(promptCost(input.reason), 2 * CUT_MARK) : 0;
  const task = fit(input.originalPrompt, Math.max(0, room - reasonRoom));
  const free = Math.max(0, room - promptCost(task));
  const rest = free - Math.min(input.reserve ?? 0, free / 2);
  const reason = fit(input.reason, Math.max(rest / 2, rest - promptCost(older.join("\n"))));
  const forNotes = Math.max(0, rest - promptCost(reason));
  while (older.length && promptCost(older.join("\n")) > forNotes) older = older.slice(1);
  return { task, reason, notes: newest ? [...older, newest] : older };
}

export function buildCleanHandoffPrompt(input: CleanHandoffInput): string {
  const diffSnippet =
    input.diff.length > MAX_DIFF_BYTES
      ? `${input.diff.slice(0, MAX_DIFF_BYTES)}\n... [diff truncated]`
      : input.diff || "(no changes yet)";
  const tail =
    input.recentLines
      .slice(-MAX_TAIL_LINES)
      .map((line) => line.slice(0, MAX_TAIL_LINE_CHARS))
      .join("\n") || "(no recent output)";

  const { task, reason, notes } = input.chosenSkills || input.steering?.length
    ? fitBefore(input)
    : { task: input.originalPrompt, reason: input.reason, notes: [] };
  const parts = [
    "# Clean Handoff Context",
    `Reason: ${reason}`,
    "",
    "## Original Task",
    task
  ];
  if (input.constraints) {
    parts.push("", "## Constraints", input.constraints);
  }
  // Before the diff: a prompt that is too long is cut at the end.
  if (notes.length) {
    parts.push("", "## Updated User Steering Instruction", notes.join("\n"));
  }
  if (input.chosenSkills) parts.push("", input.chosenSkills);
  if (input.catalog) parts.push("", input.catalog);
  if (input.skills) {
    parts.push("", "## Skills", input.skills);
  }
  parts.push(
    "",
    "## Current Worktree Diff (against the base branch)",
    diffSnippet,
    "",
    "## Recent CLI Output",
    tail
  );
  parts.push("", "Continue cleanly from the current worktree state without repeating completed work.");
  return parts.join("\n");
}
