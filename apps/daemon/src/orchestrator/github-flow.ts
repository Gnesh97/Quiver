import type { IssuePreviewInput, IssueSelection, Workspace } from "@acp/shared";
import { buildIssuePrompt, fetchIssue, githubState, parseIssueRef, ProcessError, scrubSecretsAndPii, type GithubState } from "@acp/core";

const codedError = (code: "BAD_REQUEST" | "CONFLICT", message: string) => Object.assign(new Error(message), { code });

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

  async preview(workspace: Workspace, input: IssuePreviewInput) {
    const repo = await this.repoOf(workspace);
    const number = await this.read(() => parseIssueRef(input.ref, repo));
    const issue = await this.read(() => fetchIssue(workspace.rootPath, repo, number));
    const built = buildIssuePrompt(issue, { instructions: input.instructions ?? "", includeOutsiders: input.includeOutsiders ?? false });
    const title = scrubSecretsAndPii(issue.title).text;
    return { number, title, url: issue.url, state: issue.state, ...built };
  }

  /** Reads the issue again: the agent gets what the user saw, or nothing. */
  async issuePrompt(workspace: Workspace, issue: IssueSelection, instructions: string): Promise<string> {
    if (instructions.length > 4000) throw codedError("BAD_REQUEST", "The instructions are too long.");
    const { prompt, hash } = await this.preview(workspace, { ref: String(issue.number), instructions, includeOutsiders: issue.includeOutsiders });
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
