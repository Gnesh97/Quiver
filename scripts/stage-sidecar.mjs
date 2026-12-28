// Fills build/ with what electron-builder.yml packages: the desktop app, and the daemon with its own Node runtime.
import { execFileSync, execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chmodSpawnHelper } from "./chmod-spawn-helper.mjs";
import { installedPackages, notices, packageDirs } from "./notices.mjs";
import pinToLockfile from "./pin-to-lockfile.cjs";

const NODE_VERSION = "v24.19.0";
// Of the LICENSE file at that tag: the Windows download is node.exe alone, without it.
const NODE_LICENSE_SHA256 = "148eacf7863ef4329224a29398623077200a27194aa075569faf4a0a85566ca5";
// A commit of nodejs/release-keys, so that a change there cannot add a signer here. It needs the key that signed NODE_VERSION.
const NODE_KEYRING_URL =
  "https://raw.githubusercontent.com/nodejs/release-keys/aa9c60e03ede6da1e133786ee621a6083b3a5e71/gpg-only-active-keys/pubring.kbx";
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

async function download(name, url = `https://nodejs.org/dist/${NODE_VERSION}/${name}`) {
  // The download servers answer 503 now and then, which would fail a whole release build.
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url);
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    if (attempt === 5 || (res.status !== 429 && res.status < 500)) throw new Error(`Downloading ${name} failed: ${res.status}`);
    await new Promise((resolve) => setTimeout(resolve, attempt * 5_000));
  }
}

/** The workflows build what users install, so there the list must carry the signature of a Node.js releaser. */
async function readChecksums() {
  if (!process.env.CI) {
    console.warn("Not in CI: the signature of SHASUMS256.txt is not verified.");
    return (await download("SHASUMS256.txt")).toString("utf8");
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-keys-"));
  try {
    fs.writeFileSync(path.join(dir, "keyring.kbx"), await download("the Node.js release keys", NODE_KEYRING_URL));
    // Prints only the signed text and fails on a bad signature or an unknown key. gpgv takes "C:" for a URL scheme, hence cwd.
    return execFileSync("gpgv", ["--keyring", "./keyring.kbx", "--output", "-"],
      { cwd: dir, input: await download("SHASUMS256.txt.asc"), encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** For the platform and architecture of this machine, like the native modules. */
async function stageNode() {
  const target = `${isWindows ? "win" : process.platform}-${process.arch}`;
  const name = isWindows ? `${target}/node.exe` : `node-${NODE_VERSION}-${target}.tar.gz`;
  const sums = await readChecksums();
  const expected = sums.split("\n").map((line) => line.trim().split(/\s+/)).find(([, file]) => file === name)?.[0];
  if (!expected) throw new Error(`Node ${NODE_VERSION} has no build for ${target}`);

  const isValid = (content) => crypto.createHash("sha256").update(content).digest("hex") === expected;
  const cacheRoot = process.env.ACP_SIDECAR_CACHE_DIR
    ? path.resolve(process.env.ACP_SIDECAR_CACHE_DIR)
    : path.join(root, "build/cache");
  const cached = path.join(cacheRoot, NODE_VERSION, name);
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

/** The license texts that go next to the app: Node's, and those of every third-party package in it. */
async function stageLicenses() {
  const dir = path.join(root, "build/licenses");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const nodeLicense = await download("the Node.js license", `https://raw.githubusercontent.com/nodejs/node/${NODE_VERSION}/LICENSE`);
  if (crypto.createHash("sha256").update(nodeLicense).digest("hex") !== NODE_LICENSE_SHA256) {
    throw new Error("The Node.js LICENSE does not match NODE_LICENSE_SHA256");
  }
  fs.writeFileSync(path.join(dir, "LICENSE.node.txt"), nodeLicense);

  const renderer = path.join(root, "apps/desktop/src/renderer");
  // Stylesheets that CSS imports are compiled by Tailwind, so Vite does not list them.
  const styles = [...fs.readFileSync(path.join(renderer, "index.css"), "utf8").matchAll(/^@import "([^."][^"]*)";/gm)]
    .map(([, name]) => path.join(root, "apps/desktop/node_modules", name));
  const ids = JSON.parse(fs.readFileSync(path.join(root, "build/bundled-modules.json"), "utf8"));
  const bundled = packageDirs(ids, path.join(root, "apps/desktop/node_modules/vite"));
  const installed = ["build/desktop", "build/sidecar/daemon"].flatMap((target) => installedPackages(path.join(root, target)));
  fs.writeFileSync(path.join(dir, "THIRD_PARTY_LICENSES.txt"), notices([...bundled, ...styles, ...installed]));
}

deploy("desktop", "build/desktop");
deploy("daemon", "build/sidecar/daemon");
chmodSpawnHelper(path.join(sidecar, "daemon"));
await stageNode();
await stageLicenses();
