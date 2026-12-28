import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadAcpConfig } from "./acp-config.js";

describe("the .acp.yaml of this repository", () => {
  const config = loadAcpConfig(fileURLToPath(new URL("../../..", import.meta.url)));

  it("installs instead of linking and keeps secrets denied", () => {
    expect(config?.bootstrap.link).toEqual([]);
    expect(config?.bootstrap.prepareCommands).toEqual([
      { command: "pnpm", args: ["install", "--frozen-lockfile", "--prefer-offline"], timeoutSec: 300 }
    ]);
    expect(config?.env.denyPaths).toEqual(expect.arrayContaining([".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx"]));
  });

  it("uses pnpm run, runs every shard, and excludes e2e tests and packaging", () => {
    const run = (name: "build" | "lint" | "test") => config?.verify[name].map((c) => [c.command, ...c.args].join(" "));
    expect(run("build")).toEqual(["pnpm run verify:fast:typecheck"]);
    expect(run("lint")).toEqual([]);
    expect(run("test")).toEqual([1, 2, 3, 4, 5].map((i) => `pnpm run verify:fast:test --shard=${i}/5`));
  });
});
