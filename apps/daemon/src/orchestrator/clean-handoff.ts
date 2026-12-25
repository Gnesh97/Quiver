const MAX_DIFF_BYTES = 12 * 1024;
const MAX_TAIL_LINES = 25;
// The prompt travels as a CLI argument; Windows caps the whole command line near 32k characters.
const MAX_TAIL_LINE_CHARS = 400;

export interface CleanHandoffInput {
  originalPrompt: string;
  diff: string;
  recentLines: string[];
  reason: string;
  steeringInstruction?: string;
  constraints?: string;
  /** The full text of the skills the user chose, and the list of the others; each brings its own heading. */
  chosenSkills?: string;
  catalog?: string;
  skills?: string;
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

  const parts = [
    "# Clean Handoff Context",
    `Reason: ${input.reason}`,
    "",
    "## Original Task",
    input.originalPrompt
  ];
  if (input.constraints) {
    parts.push("", "## Constraints", input.constraints);
  }
  // Before the diff: a prompt that is too long is cut at the end.
  if (input.steeringInstruction) {
    parts.push("", "## Updated User Steering Instruction", input.steeringInstruction);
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
