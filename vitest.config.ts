import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts"],
    // Many tests start several git and node processes, which takes many times longer on a busy machine.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // The developer's global hooks, signing and identity must not decide whether a test passes. Git for Windows knows this path too.
    env: { GIT_CONFIG_GLOBAL: "/dev/null" }
  }
});
