import { describe, expect, it } from "vitest";
import { githubLink } from "./external-link.js";

const base = "https://github.com/a-b/c.d_e";

describe("githubLink", () => {
  it("accepts the five supported forms and boundary lengths", () => {
    for (const suffix of [
      "pull/5", "issues/12", "actions/runs/123", "releases/tag/v1/beta+2@a%20", "releases/tag/storage%2Fv1.50.0",
      "releases/tag/a", "releases/tag/" + "a".repeat(128),
      "commit/Ab12cd3", "commit/" + "f".repeat(40)
    ]) {
      const url = base + "/" + suffix;
      expect(githubLink(url)).toBe(url);
    }
  });

  it("rejects invalid origins, path components and raw input", () => {
    for (const url of [
      "http://github.com/a/b/pull/1", "https://github.com.evil.example/a/b/pull/1",
      "https://evil.example/https://github.com/a/b/pull/1", "https://user@github.com/a/b/pull/1",
      "https://github.com/./b/pull/1", "https://github.com/a/../issues/1",
      "https://github.com/../b/pull/1", "https://github.com/a/./issues/1",
      base, base + "/pull/1?x=1", base + "/pull/1#x", base + "/pull/1/files",
      base + "/pull/1/", base + "/pull/x", base + "/issues/1\n", base + "/issues/1\0",
      base + "/actions/runs/1/extra", base + "/actions/runs/ 1", 5, undefined
    ]) expect(() => githubLink(url)).toThrow();
  });

  it("rejects unsafe tags and invalid commit hashes", () => {
    for (const suffix of [
      "releases/tag/", "releases/tag/-v1", "releases/tag/v1/", "releases/tag/a..b",
      "releases/tag/a/%2E%2e/b", "releases/tag/%2e", "releases/tag/%ZZ", "releases/tag/a b", "releases/tag/" + "a".repeat(129),
      "commit/abcdef", "commit/abcdefg", "commit/" + "a".repeat(41), "commit/abcdef1/extra"
    ]) expect(() => githubLink(base + "/" + suffix)).toThrow();
  });
});
