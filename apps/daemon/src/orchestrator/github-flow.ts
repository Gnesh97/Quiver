import type { IssuePreviewInput, IssueSelection, Workspace } from "@acp/shared";
import { buildIssuePrompt, fetchIssue, githubState, parseIssueRef, ProcessError, scrubSecretsAndPii, type GithubState } from "@acp/core";

const codedError = (code: "BAD_REQUEST" | "CONFLICT", message: string) => Object.assign(new Error(message), { code });

/** A spec's reviewer gets the request and the draft in one prompt, which has to fit clampCliPrompt. */
export const SPEC_ISSUE_CHARS = 6_000;

const NOT_READY = {
  gh_missing: "The GitHub CLI (gh) is not installed.",
  signed_out: "Sign in to GitHub first: run `gh auth login`.",
  no_remote: "This project is not connected to a GitHub repository."
} as const;

/** What the app does with GitHub, through the gh of this machine. */
export class GithubFlow {
  state(workspace: Workspace): Promise<GithubState> {
    return githubState(workspace.rootPath);
  }

  async preview(workspace: Workspace, input: IssuePreviewInput, maxChars?: number) {
    const repo = await this.repoOf(workspace);
    const number = await this.read(() => parseIssueRef(input.ref, repo));
    const issue = await this.read(() => fetchIssue(workspace.rootPath, repo, number));
    const options = { instructions: input.instructions ?? "", includeOutsiders: input.includeOutsiders ?? false };
    const built = buildIssuePrompt(issue, options);
    // The hash stays that of the full text, so a shorter prompt still matches what the user saw.
    const prompt = maxChars === undefined ? built.prompt : buildIssuePrompt(issue, { ...options, maxChars }).prompt;
    const title = scrubSecretsAndPii(issue.title).text;
    const specTruncated = buildIssuePrompt(issue, { ...options, maxChars: SPEC_ISSUE_CHARS }).truncated;
    return { number, title, url: issue.url, state: issue.state, ...built, prompt, specTruncated };
  }

  /** Reads the issue again: the agent gets what the user saw, or nothing. */
  async issuePrompt(workspace: Workspace, issue: IssueSelection, instructions: string, maxChars?: number): Promise<string> {
    if (instructions.length > 4000) throw codedError("BAD_REQUEST", "The instructions are too long.");
    const { prompt, hash } = await this.preview(workspace, { ref: String(issue.number), instructions, includeOutsiders: issue.includeOutsiders }, maxChars);
    if (hash !== issue.hash) throw codedError("CONFLICT", "The issue changed. Look at it again.");
    return prompt;
  }

  private async repoOf(workspace: Workspace): Promise<string> {
    const { state, repo } = await this.state(workspace);
    if (state !== "ready") throw codedError("CONFLICT", NOT_READY[state]);
    return repo!;
  }

  /** Whatever goes wrong while reading what the user asked for is shown to the user. */
  private async read<T>(action: () => T | Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (err: unknown) {
      const message = err instanceof ProcessError
        ? `GitHub did not answer: ${(err.stderr || err.reason).trim().slice(-500)}`
        : (err as Error).message;
      throw codedError("BAD_REQUEST", scrubSecretsAndPii(message).text);
    }
  }
}
