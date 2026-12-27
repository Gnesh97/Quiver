import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Inside a git hook these variables point at this repository, so the git commands of the tests would write to it.
for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).split(/\s+/).filter(Boolean)) delete process.env[name];

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./apps/desktop/src/renderer", import.meta.url)) } },
  test: {
    environment: "node",
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "scripts/*.test.mjs"],
    // Many tests start several git and node processes, which takes many times longer on a busy machine.
    // Windows CI runners differ by about 2x in speed: the slowest publish tests took 63 s on a slow one.
    testTimeout: 180_000,
    hookTimeout: 60_000,
    // The developer's global hooks, signing and identity must not decide whether a test passes. Git for Windows knows this path too.
    env: { GIT_CONFIG_GLOBAL: "/dev/null" }
  }
});
