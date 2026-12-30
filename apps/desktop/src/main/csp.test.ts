import { describe, expect, it } from "vitest";
import { buildDynamicCsp } from "./csp.js";

describe("buildDynamicCsp", () => {
  it("restricts connect-src to the active 127.0.0.1 daemon port only", () => {
    const csp = buildDynamicCsp(45123);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:45123 ws://127.0.0.1:45123");
    expect(csp).not.toContain("*");
  });

  it("allows the bundled font and no remote one", () => {
    expect(buildDynamicCsp(45123)).toContain("font-src 'self' data:;");
  });

  it.each([undefined, "http://localhost:5173"])("allows local media with dev origin %s", (devOrigin) => {
    const mediaSources = buildDynamicCsp(45123, devOrigin).split("; ").find((directive) => directive.startsWith("media-src "));
    expect(mediaSources).toBe("media-src 'self' data: blob:");
  });
});
