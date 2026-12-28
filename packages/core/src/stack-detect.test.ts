import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_DENY_PATHS } from "@acp/shared";
import { loadAcpConfig } from "./acp-config.js";
import { detectProjectSetup, writeAcpYamlExclusive } from "./stack-detect.js";

let root: string;
let repo: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-stack-"));
  repo = path.join(root, "repo");
  fs.mkdirSync(repo);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const file = (name: string) => path.join(repo, name);
const write = (name: string, content = "") => fs.writeFileSync(file(name), content);
const detect = () => detectProjectSetup(repo);
const command = (command: string, ...args: string[]) => ({ command, args, timeoutSec: 300 });

it("returns defaults for an empty repository without creating files", () => {
  const { stacks, exists, setup } = detect();
  expect(stacks).toEqual([]);
  expect(exists).toBe(false);
  expect(setup.env.denyPaths).toEqual(DEFAULT_DENY_PATHS);
  expect(setup.env.template).toBeNull();
  expect(fs.readdirSync(repo)).toEqual([]);
});

it.each([
  ["npm", ""],
  ["pnpm", "pnpm-lock.yaml"],
  ["yarn", "yarn.lock"],
  ["bun", "bun.lock"],
  ["bun", "bun.lockb"]
] as const)("links single-package %s dependencies and orders verification (%s)", (pm, lock) => {
  write("package.json", JSON.stringify({
    scripts: { build: "tsc", typecheck: "tsc --noEmit", lint: "eslint .", test: "vitest" }
  }));
  if (lock) write(lock);
  fs.mkdirSync(file("node_modules"));
  const { stacks, setup } = detect();
  expect(stacks).toEqual(["node"]);
  expect(setup.bootstrap.link).toEqual(["node_modules"]);
  expect(setup.bootstrap.prepareCommands).toEqual([]);
  expect(setup.verify).toEqual({
    build: [command(pm, "run", "build"), command(pm, "run", "typecheck")],
    lint: [command(pm, "run", "lint")],
    test: [command(pm, "run", "test")]
  });
});

it("omits the npm init stub and unusable scripts", () => {
  write("package.json", JSON.stringify({
    scripts: { test: 'echo "Error: no test specified" && exit 1', lint: false, build: "", typecheck: " " }
  }));
  expect(detect().setup.verify).toEqual({ build: [], lint: [], test: [] });
});

it.each(["workspaces", "pnpm-workspace.yaml", "turbo.json", "nx.json", "lerna.json"])(
  "prepares a monorepo with %s even when node_modules exists",
  (marker) => {
    write("package.json", marker === "workspaces" ? '{"workspaces":["packages/*"]}' : "{}");
    if (marker !== "workspaces") write(marker);
    write("pnpm-lock.yaml");
    fs.mkdirSync(file("node_modules"));
    const { bootstrap } = detect().setup;
    expect(bootstrap.link).toEqual([]);
    expect(bootstrap.prepareCommands).toEqual([command("pnpm", "install", "--frozen-lockfile")]);
  }
);

it.each([
  ["", "install"],
  ["package-lock.json", "ci"],
  ["npm-shrinkwrap.json", "ci"]
] as const)("uses npm with lockfile '%s' when dependencies are missing", (lock, action) => {
  write("package.json", "{}");
  if (lock) write(lock);
  expect(detect().setup.bootstrap.prepareCommands).toEqual([command("npm", action)]);
});

it("detects pnpm with a lockfile larger than 1 MiB", () => {
  write("package.json", "{}");
  write("pnpm-lock.yaml", " ".repeat(1_048_577));
  expect(detect().setup.bootstrap.prepareCommands).toEqual([command("pnpm", "install", "--frozen-lockfile")]);
});

it("prioritizes pnpm, yarn, then bun over npm", () => {
  write("package.json", "{}");
  for (const lock of ["package-lock.json", "bun.lockb", "yarn.lock", "pnpm-lock.yaml"]) write(lock);
  for (const [pm, lock] of [["pnpm", "pnpm-lock.yaml"], ["yarn", "yarn.lock"], ["bun", "bun.lockb"]] as const) {
    expect(detect().setup.bootstrap.prepareCommands).toEqual([command(pm, "install", "--frozen-lockfile")]);
    fs.unlinkSync(file(lock));
  }
});

it("runs pytest and ruff through uv when pyproject mentions them", () => {
  write("uv.lock");
  write("pyproject.toml", "[tool.PyTest.ini_options]\n[tool.RUFF]");
  const { stacks, setup } = detect();
  expect(stacks).toEqual(["python"]);
  expect(setup.verify.test).toEqual([command("uv", "run", "pytest")]);
  expect(setup.verify.lint).toEqual([command("uv", "run", "ruff", "check", ".")]);
});

it("recognizes standalone pytest.ini", () => {
  write("pytest.ini");
  expect(detect().stacks).toEqual(["python"]);
  expect(detect().setup.verify.test).toEqual([command("pytest")]);
});

it("recognizes uv.lock alone without guessing verification tools", () => {
  write("uv.lock");
  const { stacks, setup } = detect();
  expect(stacks).toEqual(["python"]);
  expect(setup.verify).toEqual({ build: [], lint: [], test: [] });
});

it("combines Node and Python commands without using script bodies as arguments", () => {
  write("package.json", '{"scripts":{"test":"custom test","lint":"custom lint","build":"custom build"}}');
  write("pyproject.toml", "[tool.ruff]");
  write("pytest.ini");
  const { stacks, setup } = detect();
  expect(stacks).toEqual(["node", "python"]);
  expect(setup.verify).toEqual({
    build: [command("npm", "run", "build")],
    lint: [command("npm", "run", "lint"), command("ruff", "check", ".")],
    test: [command("npm", "run", "test"), command("pytest")]
  });
});

it.each(["ruff.toml", ".ruff.toml"])("uses tests and %s with pyproject", (ruff) => {
  fs.mkdirSync(file("tests"));
  write("tests/test_sample.py");
  write(ruff);
  expect(detect().stacks).toEqual([]);
  write("pyproject.toml", "[project]");
  expect(detect().setup.verify.test).toEqual([command("pytest")]);
  expect(detect().setup.verify.lint).toEqual([command("ruff", "check", ".")]);
});

it("does not trigger pytest for a non-Python tests directory in a mixed repo", () => {
  write("package.json", '{"scripts":{"test":"vitest"}}');
  write("pyproject.toml", "[project]");
  fs.mkdirSync(file("tests/unit"), { recursive: true });
  write("tests/unit/ui.test.ts");
  const { stacks, setup } = detect();
  expect(stacks).toEqual(["node", "python"]);
  expect(setup.verify.test).toEqual([command("npm", "run", "test")]);
});

it("detects nested Python test files under tests subdirectories", () => {
  write("pyproject.toml", "[project]");
  fs.mkdirSync(file("tests/unit"), { recursive: true });
  write("tests/unit/test_parser.py");
  expect(detect().setup.verify.test).toEqual([command("pytest")]);
});

it("detects lockfile-free pnpm workspaces and declared packageManager without frozen lockfile", () => {
  write("package.json", "{}");
  write("pnpm-workspace.yaml");
  expect(detect().setup.bootstrap.prepareCommands).toEqual([command("pnpm", "install")]);
  fs.unlinkSync(file("pnpm-workspace.yaml"));
  write("package.json", '{"packageManager":"yarn@4.0.0"}');
  expect(detect().setup.bootstrap.prepareCommands).toEqual([command("yarn", "install")]);
});

it("combines all four stacks in deterministic order", () => {
  write("Cargo.toml");
  write("go.mod");
  write("pytest.ini");
  write("package.json", '{"scripts":{"test":"vitest"}}');
  const { stacks, setup } = detect();
  expect(stacks).toEqual(["node", "python", "go", "rust"]);
  expect(setup.verify.test).toEqual([
    command("npm", "run", "test"), command("pytest"), command("go", "test", "./..."), command("cargo", "test")
  ]);
});

it("detects root secrets once in fixed order and ignores nested files", () => {
  fs.mkdirSync(file("secrets"));
  write("secrets/id_dsa");
  write("secrets/hidden.pfx");
  write(".env.example");
  write("cert.p12");
  write("another.p12");
  write("id_rsa");
  write("id_ed25519.pub");
  expect(detect().setup.env.denyPaths).not.toContain("*.pfx");
  write("cert.pfx");
  const { env } = detect().setup;
  expect(env.template).toBe(".env.example");
  expect(env.denyPaths).toEqual([
    ...DEFAULT_DENY_PATHS.filter(p => p !== "*.pem" && p !== "*.key"),
    "secrets/**", "*.p12", "*.pfx", "id_rsa*", "id_ed25519*"
  ]);
});

it("detects mixed-case secret names and large certificates", () => {
  write("cert.PFX");
  write("large.p12", " ".repeat(1_048_577));
  write("ID_RSA");
  write("Id_Ed25519.pub");
  expect(detect().setup.env.denyPaths).toEqual(expect.arrayContaining([
    "*.p12", "*.pfx", "id_rsa*", "id_ed25519*"
  ]));
});

it.each(["{", "null", "[]", "false", '"text"'])("ignores invalid or non-object package.json %s", (raw) => {
  write("package.json", raw);
  write("go.mod");
  expect(detect().stacks).toEqual(["go"]);
});

it("accepts exactly 1 MiB and skips larger manifests", () => {
  const manifest = "{}".padEnd(1_048_576);
  write("package.json", manifest);
  expect(detect().stacks).toEqual(["node"]);
  write("package.json", manifest + " ");
  expect(detect().stacks).toEqual([]);
});

it("ignores directories named after files and files named after directories", () => {
  for (const name of ["go.mod", "Cargo.toml", ".env.example", "cert.pfx"]) fs.mkdirSync(file(name));
  for (const name of ["node_modules", "secrets", "tests"]) write(name);
  write("package.json", '{"scripts":{"test":false}}');
  write("pyproject.toml", "[project]");
  const { stacks, setup } = detect();
  expect(stacks).toEqual(["node", "python"]);
  expect(setup.bootstrap.link).toEqual([]);
  expect(setup.verify.test).toEqual([]);
  expect(setup.env.template).toBeNull();
  expect(setup.env.denyPaths).toEqual(DEFAULT_DENY_PATHS);
});

function linkDependencies(target: string) {
  fs.mkdirSync(target);
  try {
    fs.symlinkSync(target, file("node_modules"), "dir");
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    fs.symlinkSync(target, file("node_modules"), "junction");
  }
}

it("ignores a directory link escaping the repository", () => {
  write("package.json", "{}");
  linkDependencies(path.join(root, "outside"));
  expect(detect().setup.bootstrap.link).toEqual([]);
  expect(detect().setup.bootstrap.prepareCommands).toEqual([command("npm", "install")]);
});

it("installs dependencies when node_modules links inside the repository", () => {
  write("package.json", "{}");
  linkDependencies(file("deps"));
  expect(detect().setup.bootstrap.link).toEqual([]);
  expect(detect().setup.bootstrap.prepareCommands).toEqual([command("npm", "install")]);
});

it("recognizes an internal tests directory linked to ..foo", () => {
  write("pyproject.toml", "[project]");
  fs.mkdirSync(file("..foo"));
  write("..foo/test_internal.py");
  fs.symlinkSync(file("..foo"), file("tests"), process.platform === "win32" ? "junction" : "dir");
  expect(detect().setup.verify.test).toEqual([command("pytest")]);
});

it("reads an internal ..foo manifest but skips a linked env template", ({ skip }) => {
  fs.mkdirSync(file("..foo"));
  write("..foo/package.json", "{}");
  write("template");
  try {
    fs.symlinkSync(file("..foo/package.json"), file("package.json"), "file");
    fs.symlinkSync(file("template"), file(".env.example"), "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return skip("File symlinks require additional privileges");
  }
  const { stacks, setup } = detect();
  expect(stacks).toEqual(["node"]);
  expect(setup.env.template).toBeNull();
});

it("ignores escaping file links and counts a dangling config link", ({ skip }) => {
  const outside = path.join(root, "outside.json");
  fs.writeFileSync(outside, "{}");
  try {
    fs.symlinkSync(outside, file("package.json"), "file");
    fs.symlinkSync(outside, file(".env.example"), "file");
    fs.symlinkSync(path.join(root, "missing"), file(".acp.yaml"), "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return skip("File symlinks require additional privileges");
  }
  const { stacks, setup, exists } = detect();
  expect(stacks).toEqual([]);
  expect(setup.env.template).toBeNull();
  expect(exists).toBe(true);
  expect(() => writeAcpYamlExclusive(repo, setup)).toThrow(expect.objectContaining({ code: "CONFLICT" }));
});

it("writes validated YAML that round-trips through loadAcpConfig", () => {
  write("package.json", '{"scripts":{"build":"tsc"}}');
  write("pytest.ini");
  const { setup } = detect();
  expect(writeAcpYamlExclusive(repo, setup)).toBe(file(".acp.yaml"));
  expect(loadAcpConfig(repo)).toEqual(setup);
  expect(fs.readdirSync(repo).sort()).toEqual([".acp.yaml", "package.json", "pytest.ini"]);
});

it("cleans up a failed sync without publishing a config", () => {
  const { setup } = detect();
  const failure = Object.assign(new Error("Disk full"), { code: "ENOSPC" });
  const sync = vi.spyOn(fs, "fsyncSync").mockImplementation(() => { throw failure; });
  try {
    expect(() => writeAcpYamlExclusive(repo, setup)).toThrow(failure);
    expect(fs.readdirSync(repo)).toEqual([]);
  } finally {
    sync.mockRestore();
  }
});

it.each(["EPERM", "ENOTSUP", "EXDEV"])("falls back to exclusive creation on link error %s", code => {
  const { setup } = detect();
  const link = vi.spyOn(fs, "linkSync").mockImplementation(() => {
    throw Object.assign(new Error("Link unavailable"), { code });
  });
  try {
    writeAcpYamlExclusive(repo, setup);
    expect(link).toHaveBeenCalledOnce();
    expect(loadAcpConfig(repo)).toEqual(setup);
    expect(() => writeAcpYamlExclusive(repo, setup)).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    expect(fs.readdirSync(repo)).toEqual([".acp.yaml"]);
  } finally {
    link.mockRestore();
  }
});

it("removes a partial config if the hard-link fallback fails after opening", () => {
  const { setup } = detect();
  const failure = Object.assign(new Error("Disk full"), { code: "ENOSPC" });
  const link = vi.spyOn(fs, "linkSync").mockImplementation(() => {
    throw Object.assign(new Error("Link unavailable"), { code: "EXDEV" });
  });
  const realWrite = fs.writeFileSync;
  let calls = 0;
  const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
    calls++;
    if (calls === 2) throw failure;
    return realWrite(...args);
  });
  try {
    expect(() => writeAcpYamlExclusive(repo, setup)).toThrow(failure);
    expect(fs.readdirSync(repo)).toEqual([]);
  } finally {
    writeSpy.mockRestore();
    link.mockRestore();
  }
  expect(writeAcpYamlExclusive(repo, setup)).toBe(file(".acp.yaml"));
  expect(loadAcpConfig(repo)).toEqual(setup);
});

it("rejects invalid setup before creating a file", () => {
  const { setup } = detect();
  expect(() => writeAcpYamlExclusive(repo, { ...setup, env: { ...setup.env, template: "../secret" } })).toThrow();
  expect(fs.existsSync(file(".acp.yaml"))).toBe(false);
});

it("preserves every byte of an existing config even when it cannot be parsed", () => {
  const bytes = Buffer.from([0xff, 0x00, 0x0d, 0x0a]);
  fs.writeFileSync(file(".acp.yaml"), bytes);
  const { exists, setup } = detect();
  expect(exists).toBe(true);
  expect(() => writeAcpYamlExclusive(repo, setup)).toThrow(expect.objectContaining({
    code: "CONFLICT", message: ".acp.yaml already exists"
  }));
  expect(fs.readFileSync(file(".acp.yaml"))).toEqual(bytes);
  expect(fs.readdirSync(repo)).toEqual([".acp.yaml"]);
});
