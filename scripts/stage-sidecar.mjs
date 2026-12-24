// Fills build/ with what electron-builder.yml packages: the desktop app, and the daemon with its own Node runtime.
import { execFileSync, execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chmodSpawnHelper } from "./chmod-spawn-helper.mjs";
import pinToLockfile from "./pin-to-lockfile.cjs";

const NODE_VERSION = "v24.19.0";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sidecar = path.join(root, "build/sidecar");
const isWindows = process.platform === "win32";

const readVersion = (app) => JSON.parse(fs.readFileSync(path.join(root, "apps", app, "package.json"), "utf8")).version;
if (readVersion("daemon") !== readVersion("desktop")) {
  throw new Error(`apps/daemon is ${readVersion("daemon")} but apps/desktop is ${readVersion("desktop")}: the app would replace its own daemon on every start`);
}
if (process.version !== NODE_VERSION) {
  throw new Error(`Run this with Node ${NODE_VERSION}, not ${process.version}: the native modules are installed for the Node that runs this script`);
}
const electronVersion = createRequire(path.join(root, "apps/desktop/package.json"))("electron/package.json").version;
const packagedElectron = /^electronVersion: (\S+)/m.exec(fs.readFileSync(path.join(root, "electron-builder.yml"), "utf8"))?.[1];
if (packagedElectron !== electronVersion) {
  throw new Error(`electron-builder.yml packages Electron ${packagedElectron}, but apps/desktop is developed with ${electronVersion}`);
}

/** Hoisted, because the links of pnpm's default layout do not survive being packaged. */
function deploy(app, target) {
  const dir = path.join(root, target);
  fs.rmSync(dir, { recursive: true, force: true });
  // Through a shell, because pnpm is a .cmd file on Windows. All arguments are fixed.
  execSync(`pnpm --filter @acp/${app} --config.node-linker=hoisted --config.pnpmfile=scripts/pin-to-lockfile.cjs deploy --prod ${target}`,
    { cwd: root, stdio: "inherit" });
  for (const file of fs.globSync("**/node_modules/{*,@*/*}/package.json", { cwd: dir })) {
    const { name, version } = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    if (!pinToLockfile.isLocked(name, version)) throw new Error(`${name}@${version} in ${target} is not in pnpm-lock.yaml`);
  }
}

async function download(name) {
  const res = await fetch(`https://nodejs.org/dist/${NODE_VERSION}/${name}`);
  if (!res.ok) throw new Error(`Downloading ${name} failed: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** For the platform and architecture of this machine, like the native modules. */
async function stageNode() {
  const target = `${isWindows ? "win" : process.platform}-${process.arch}`;
  const name = isWindows ? `${target}/node.exe` : `node-${NODE_VERSION}-${target}.tar.gz`;
  const sums = (await download("SHASUMS256.txt")).toString("utf8");
  const expected = sums.split("\n").map((line) => line.trim().split(/\s+/)).find(([, file]) => file === name)?.[0];
  if (!expected) throw new Error(`Node ${NODE_VERSION} has no build for ${target}`);

  const isValid = (content) => crypto.createHash("sha256").update(content).digest("hex") === expected;
  const cached = path.join(root, "build/cache", NODE_VERSION, name);
  if (!fs.existsSync(cached) || !isValid(fs.readFileSync(cached))) {
    const content = await download(name);
    if (!isValid(content)) throw new Error(`The checksum of ${name} does not match SHASUMS256.txt`);
    fs.mkdirSync(path.dirname(cached), { recursive: true });
    fs.writeFileSync(cached, content);
  }
  if (isWindows) {
    fs.copyFileSync(cached, path.join(sidecar, "node.exe"));
  } else {
    execFileSync("tar", ["-xzf", cached, "-C", sidecar, "--strip-components=2", `node-${NODE_VERSION}-${target}/bin/node`]);
  }
}

deploy("desktop", "build/desktop");
deploy("daemon", "build/sidecar/daemon");
chmodSpawnHelper(path.join(sidecar, "daemon"));
await stageNode();
