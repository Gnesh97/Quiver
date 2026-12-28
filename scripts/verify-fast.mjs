import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const configTest = "packages/core/src/repo-acp-config.test.ts";
const packages = ["apps", "packages"].flatMap((group) =>
  readdirSync(resolve(root, group)).map((name) => group + "/" + name)
).filter((dir) => existsSync(resolve(root, dir, "package.json"))).map((dir) => ({
  dir, ...JSON.parse(readFileSync(resolve(root, dir, "package.json"), "utf8"))
}));

function changedFiles() {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  for (const branch of ["origin/main", "main"]) {
    try {
      const base = git("merge-base", "HEAD", branch).trim();
      return (git("diff", "--name-only", "-z", "--no-renames", base, "--") +
        git("ls-files", "-z", "--others", "--exclude-standard")).split("\0").filter(Boolean);
    } catch {
      // A local clone may have only main. If neither comparison works, verify everything.
    }
  }
  return null;
}

// null means full verification. An empty list means no checks.
export function select(files) {
  if (!files) return null;
  const targets = new Set();
  const changed = new Set();
  for (const file of files) {
    if (/\.md$|^docs\//i.test(file)) continue;
    if (file === ".acp.yaml") targets.add(configTest);
    else if (file.startsWith("scripts/")) targets.add("scripts");
    else {
      const pkg = packages.find(({ dir }) => file.startsWith(dir + "/"));
      if (!pkg) return null;
      changed.add(pkg.name);
    }
  }
  for (const pkg of packages) {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies };
    if (changed.has(pkg.name) || Object.keys(deps).some((dep) => changed.has(dep))) targets.add(pkg.dir);
  }
  if (targets.has("packages/core")) targets.delete(configTest);
  return [...targets];
}

function pnpm(...args) {
  // pnpm run provides its JS entry point, avoiding cmd.exe quoting and .cmd spawning on Windows.
  const result = spawnSync(process.execPath, [process.env.npm_execpath, ...args], { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function verify(mode, args) {
  const targets = select(changedFiles());
  if (!targets?.length && targets !== null) return;
  const affected = packages.filter(({ dir }) => !targets || targets.includes(dir));
  const filters = affected.flatMap(({ name }) => ["--filter", name]);
  if (mode === "typecheck") {
    if (!targets) {
      pnpm("run", "build");
      pnpm("run", "typecheck");
    } else if (filters.length) {
      pnpm(...affected.flatMap(({ name }) => ["--filter", name + "..."]), "build");
      pnpm(...filters, "typecheck");
    }
    return;
  }
  // Tests import workspace dependencies via dist. Build them even if typecheck was skipped.
  if (!targets || targets.includes("scripts")) pnpm("--filter", "./packages/*", "build");
  else {
    const needed = [...affected, ...(targets.includes(configTest) ? [packages.find((p) => p.dir === "packages/core")] : [])];
    pnpm(...needed.flatMap(({ name }) => ["--filter", name + "^..."]), "build");
  }
  pnpm("run", "test", ...(targets ?? []), "--passWithNoTests", ...args);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verify(process.argv[2], process.argv.slice(3));
}
