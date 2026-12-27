import { execFileSync } from "node:child_process";
import { defineConfig } from "vitest/config";

for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).split(/\s+/).filter(Boolean)) delete process.env[name];

// Drives the built app in a real window: run `pnpm build` first. On Linux without a display, use xvfb-run.
export default defineConfig({
  test: {
    environment: "node",
    include: ["apps/desktop/e2e/**/*.e2e.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Electron windows share keyboard focus on the desktop.
    fileParallelism: false,
    // The steps build on each other.
    bail: 1,
    env: { GIT_CONFIG_GLOBAL: "/dev/null" }
  }
});
