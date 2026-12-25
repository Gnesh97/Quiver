import { describe, expect, it } from "vitest";
import { githubLink } from "./external-link.js";

describe("links the app hands to the browser", () => {
  it("opens only GitHub issue and pull request links", () => {
    for (const url of ["https://github.com/acme/app/pull/5", "https://github.com/a-b/c.d_e/issues/12"]) expect(githubLink(url)).toBe(url);
    for (const url of [
      "http://github.com/acme/app/pull/5", "https://github.com.evil.example/acme/app/pull/5", "https://evil.example/https://github.com/a/b/pull/1",
      "https://user@github.com/acme/app/pull/5", "https://github.com/acme/app/pull/5?x=1", "https://github.com/acme/app/pull/5/files",
      "https://github.com/acme/app", "https://github.com/acme/app/pull/x", "file:///etc/passwd", "https://github.com/acme/app/pull/5\n", 5, undefined
    ]) expect(() => githubLink(url)).toThrow("Not a GitHub issue or pull request link");
  });
});
