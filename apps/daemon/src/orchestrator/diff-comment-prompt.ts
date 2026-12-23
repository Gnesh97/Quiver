import type { DiffComment } from "@acp/shared";

export function buildDiffCommentPrompt(comment: DiffComment, originalTaskPrompt: string): string {
  const parts = [
    "# Inline Diff Review Fix",
    `Original task: ${originalTaskPrompt}`,
    `Target file: ${comment.filePath} (lines ${comment.startLine}-${comment.endLine})`
  ];
  if (comment.codeSnippet.trim()) {
    parts.push("", "## Referenced Code", "```", comment.codeSnippet.trim(), "```");
  }
  parts.push(
    "",
    "## Reviewer Comment",
    comment.body,
    "",
    "Apply the smallest targeted fix in the current worktree to address this review comment without reverting unrelated changes."
  );
  return parts.join("\n");
}
