const GITHUB_ITEM = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(.+)$/;
const ITEM_SUFFIX = /^(?:(?:pull|issues|actions\/runs)\/\d+|commit\/[A-Fa-f0-9]{7,40})$/;
const TAG_SUFFIX = /^releases\/tag\/(?!-)[A-Za-z0-9._/%+@-]{1,128}$/;

function isSafeTagSuffix(suffix: string): boolean {
  if (!TAG_SUFFIX.test(suffix) || suffix.endsWith("/") || /\.\.|%2e%2e/i.test(suffix)) return false;
  const tag = suffix.slice("releases/tag/".length);
  for (const segment of tag.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (!decoded || decoded.includes("\\")) return false;
    const parts = decoded.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) return false;
  }
  return true;
}

/** Check the original path before URL normalization can remove dot segments. */
export function githubLink(url: unknown): string {
  if (typeof url !== "string") throw new Error("Invalid repository link");
  const match = GITHUB_ITEM.exec(url);
  if (!match || match[1] === "." || match[1] === ".." || match[2] === "." || match[2] === "..") {
    throw new Error("Invalid repository link");
  }
  const suffix = match[3]!;
  if (!ITEM_SUFFIX.test(suffix) && !isSafeTagSuffix(suffix)) throw new Error("Invalid repository link");
  return url;
}
