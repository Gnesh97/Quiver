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
  /** Room that the caller needs after the chosen skills; the reason and the notes give up at most half of theirs for it. */
  reserve?: number;
}

/** Room for the headings around the parts, and for the mark that a cut leaves. */
const HEADINGS = 200;
export const CUT_MARK = 60;

/** What is left for the text before `chosen`, so that the cut at the end of a prompt cannot reach into it. */
export const roomBefore = (chosen: string): number => Math.max(0, MAX_PROMPT_CHARS - HEADINGS - CUT_MARK - promptCost(chosen));

/** `text` cut to `room`, with the mark of the cut inside it. */
export const fit = (text: string, room: number): string =>
  promptCost(text) <= room ? text : clampCliPrompt(text, room - CUT_MARK);

/** The task keeps its place first, as it was checked to fit beside the skills; the reason and the notes share the rest. */
function fitBefore(chosen: string, task: string, reason: string, notes: string[], reserve: number): { task: string; reason: string; notes: string[] } {
  const room = roomBefore(chosen);
  task = fit(task, room);
  const free = Math.max(0, room - promptCost(task));
  const rest = free - Math.min(reserve, free / 2);
  reason = fit(reason, Math.max(rest / 2, rest - promptCost(notes.join("\n"))));
  const forNotes = Math.max(0, rest - promptCost(reason));
  // The newest note counts most.
  while (notes.length > 1 && promptCost(notes.join("\n")) > forNotes) notes = notes.slice(1);
  return { task, reason, notes: notes.map((note) => fit(note, forNotes)) };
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

  const whole = { task: input.originalPrompt, reason: input.reason, notes: input.steering ?? [] };
  const { task, reason, notes } = input.chosenSkills
    ? fitBefore(input.chosenSkills, whole.task, whole.reason, whole.notes, input.reserve ?? 0)
    : whole;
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
