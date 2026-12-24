import { defineConfig } from "vitest/config";

// Calls the installed CLIs with the developer's own login, so it uses subscription quota. Run with `pnpm test:adapters`.
export default defineConfig({
  test: {
    environment: "node",
    include: ["packages/adapters/src/**/*.live.ts"],
    reporters: ["verbose"],
    testTimeout: 240_000
  }
});
