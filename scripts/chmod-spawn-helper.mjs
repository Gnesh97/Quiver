// node-pty 1.1.0 publishes its macOS spawn-helper without the executable bit, so pty.spawn fails until it is set.
// Runs on `pnpm install`, and from stage-sidecar.mjs for the packaged copy. Needs no particular Node version.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** `packageDir` is a package that depends on node-pty. */
export function chmodSpawnHelper(packageDir) {
  if (process.platform !== "darwin") return;
  const require = createRequire(path.join(packageDir, "package.json"));
  const prebuilds = path.join(path.dirname(require.resolve("node-pty/package.json")), "prebuilds");
  // Both architectures. A node-pty built from source has no prebuild for this one and needs no fix.
  for (const name of fs.readdirSync(prebuilds)) {
    const helper = path.join(prebuilds, name, "spawn-helper");
    if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
  }
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] === self) chmodSpawnHelper(path.resolve(path.dirname(self), "../apps/daemon"));
