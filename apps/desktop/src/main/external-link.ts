const GITHUB_ITEM = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(pull|issues)\/\d+$/;

/** The renderer's way out of the app: a GitHub issue or pull request and nothing else. */
export function githubLink(url: unknown): string {
  if (typeof url !== "string" || !GITHUB_ITEM.test(url)) throw new Error("Not a GitHub issue or pull request link");
  return url;
}
