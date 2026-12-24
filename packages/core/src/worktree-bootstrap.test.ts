import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { AcpProjectConfigSchema, DEFAULT_DENY_PATHS } from "@acp/shared";
import { loadAcpConfig } from "./acp-config.js";
import { matchDenyPath, WorktreeBootstrapManager } from "./worktree-bootstrap.js";
import { WorktreeManager } from "./worktree-manager.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initRepo(): string {
  const dir = tempDir("acp-boot-repo-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  fs.writeFileSync(path.join(dir, "README.md"), "init\n", "utf8");
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n", "utf8");
  git("add", ".");
  git("commit", "-m", "init");
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

describe("loadAcpConfig & matchDenyPath", () => {
  it("loads optional .acp.yaml and validates defaults and invalid paths", () => {
    const dir = tempDir("acp-config-");
    expect(loadAcpConfig(dir)).toBeNull();
    writeFile(dir, ".acp.yaml", "version: 1\nbootstrap:\n  link: [node_modules]\n");
    expect(loadAcpConfig(dir)?.bootstrap.link).toEqual(["node_modules"]);
    expect(loadAcpConfig(dir)?.env.denyPaths).toEqual(DEFAULT_DENY_PATHS);
    writeFile(dir, ".acp.yaml", "version: 1\nbootstrap:\n  copy: [../outside]\n");
    expect(() => loadAcpConfig(dir)).toThrow();
    writeFile(dir, ".acp.yaml", "version: [\n");
    expect(() => loadAcpConfig(dir)).toThrow();
  });

  it("enforces deny patterns with ordered negation and both path separators", () => {
    expect(matchDenyPath(".env", DEFAULT_DENY_PATHS)).toBe(true);
    expect(matchDenyPath(".env.local", DEFAULT_DENY_PATHS)).toBe(true);
    expect(matchDenyPath("apps/api/.env.production", DEFAULT_DENY_PATHS)).toBe(true);
    expect(matchDenyPath("certs/prod.pem", DEFAULT_DENY_PATHS)).toBe(true);
    expect(matchDenyPath("packages\\app\\prod.KEY", DEFAULT_DENY_PATHS)).toBe(true);
    expect(matchDenyPath(".env.example", DEFAULT_DENY_PATHS)).toBe(false);
    expect(matchDenyPath("apps/api/.env.test.example", DEFAULT_DENY_PATHS)).toBe(false);
    expect(matchDenyPath("src/index.ts", DEFAULT_DENY_PATHS)).toBe(false);
    expect(matchDenyPath("prod.pem", ["**/*.pem"])).toBe(true);
    expect(matchDenyPath("certs/nested/prod.pem", ["**/*.pem"])).toBe(true);
    expect(matchDenyPath("apps/api/secret.txt", ["apps/**/secret.?xt", "!apps/api/secret.txt"])).toBe(false);
  });

  it.each(["secrets/", "./secrets", "./secrets/", ".\\secrets\\"])("matches the directory for the pattern %s", (pattern) => {
    expect(matchDenyPath("secrets", [pattern])).toBe(true);
    expect(matchDenyPath("secrets/", [pattern])).toBe(true);
    expect(matchDenyPath("secrets2", [pattern])).toBe(false);
    expect(matchDenyPath("secrets", ["secrets", `!${pattern}`])).toBe(false);
  });

  it.each(["/secrets", "/secrets/", "\\secrets"])("anchors the pattern %s to the repository root", (pattern) => {
    expect(matchDenyPath("secrets", [pattern])).toBe(true);
    expect(matchDenyPath("Secrets/deep/k.txt", [pattern])).toBe(true);
    expect(matchDenyPath("app/secrets", [pattern])).toBe(false);
    expect(matchDenyPath("secrets2", [pattern])).toBe(false);
    expect(matchDenyPath("secrets", ["secrets", `!${pattern}`])).toBe(false);
  });

  it("covers everything below a denied directory", () => {
    expect(matchDenyPath("vendor/secrets/a/b.txt", ["vendor/secrets"])).toBe(true);
    expect(matchDenyPath("vendor/secrets/a/b.txt", ["vendor/secrets", "!vendor/secrets/a"])).toBe(true);
    expect(matchDenyPath("vendor/other/b.txt", ["vendor/secrets"])).toBe(false);
  });

  it("copies nothing from a directory denied with a trailing slash and reports it as denied", async () => {
    const repoPath = tempDir("acp-deny-repo-");
    const worktreePath = tempDir("acp-deny-wt-");
    writeFile(repoPath, "conf/a.txt", "a");
    writeFile(repoPath, "conf/secrets/k.txt", "S");
    const config = AcpProjectConfigSchema.parse({ version: 1, bootstrap: { copy: ["conf"] }, env: { denyPaths: ["conf/secrets/"] } });
    const res = await new WorktreeBootstrapManager().apply({ repoPath, worktreePath, config });
    expect(fs.existsSync(path.join(worktreePath, "conf/a.txt"))).toBe(true);
    expect(fs.existsSync(path.join(worktreePath, "conf/secrets"))).toBe(false);
    expect(res.deniedAbsPaths).toContain(path.join(repoPath, "conf", "secrets"));
  });
});

describe("WorktreeBootstrapManager", () => {
  it("links dependencies, isolates .env, gates hooks, and preserves the parent on cleanup", async () => {
    const repoDir = initRepo();
    const wtRoot = tempDir("acp-boot-wt-");
    const wm = new WorktreeManager();
    const { worktreePath, branchName } = await wm.createWorktree({
      repoPath: repoDir, baseBranch: "main", taskId: "t1", worktreeRoot: wtRoot
    });
    writeFile(repoDir, "node_modules/pkg/index.js", "module.exports = 42;\n");
    writeFile(repoDir, ".env", "SECRET=prod-value\n");
    writeFile(repoDir, ".env.example", "SECRET=test-default\r\nPORT=3000\r\n");

    const config = AcpProjectConfigSchema.parse({
      version: 1,
      bootstrap: {
        link: ["node_modules", ".env"],
        copy: [".env"],
        prepareCommands: [{ command: process.execPath, args: ["-e", "require('fs').writeFileSync('hook.txt', 'ran')"] }],
        cleanupCommands: [{ command: process.execPath, args: ["-e", "require('fs').writeFileSync('cleanup.txt', 'ran')"] }]
      },
      env: { template: ".env.example", target: ".env", overrides: { NODE_ENV: "test", PORT: "4100" } }
    });

    const boot = new WorktreeBootstrapManager();
    const res = await boot.apply({ repoPath: repoDir, worktreePath, config });
    expect(res.linkedPaths).toEqual(["node_modules"]);
    expect(res.copiedPaths).toEqual([]);
    expect(res.warnings.filter((warning) => warning.includes(".env"))).toHaveLength(2);
    expect(res.warnings.some((warning) => warning.includes("prepareCommands"))).toBe(true);
    expect(fs.lstatSync(path.join(worktreePath, "node_modules")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(worktreePath, "node_modules", "pkg", "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(worktreePath, "hook.txt"))).toBe(false);

    expect(res.injectedEnvPath).toBe(path.resolve(worktreePath, ".env"));
    const injected = fs.readFileSync(res.injectedEnvPath!, "utf8");
    expect(injected).toContain("SECRET=test-default");
    expect(injected).toContain("PORT=4100");
    expect(injected).toContain("NODE_ENV=test");
    expect(injected).not.toMatch(/prod-value|PORT=3000/);
    expect(fs.readFileSync(path.join(repoDir, ".env"), "utf8")).toBe("SECRET=prod-value\n");
    expect(res.deniedAbsPaths).toContain(path.resolve(repoDir, ".env"));
    expect(res.deniedAbsPaths).not.toContain(path.resolve(worktreePath, ".env"));
    expect(await wm.getDiff(worktreePath)).not.toContain("node_modules");

    await boot.apply({ repoPath: repoDir, worktreePath, config, allowCommands: true });
    expect(fs.readFileSync(path.join(worktreePath, "hook.txt"), "utf8")).toBe("ran");
    await boot.cleanup({ worktreePath, config });
    expect(fs.existsSync(path.join(worktreePath, "cleanup.txt"))).toBe(false);
    expect(fs.existsSync(path.join(worktreePath, "node_modules"))).toBe(false);
    await boot.cleanup({ worktreePath, config, allowCommands: true });
    expect(fs.readFileSync(path.join(worktreePath, "cleanup.txt"), "utf8")).toBe("ran");
    await wm.removeWorktree(repoDir, worktreePath, branchName);
    expect(fs.readFileSync(path.join(repoDir, "node_modules", "pkg", "index.js"), "utf8")).toContain("42");
  });

  it.each([
    { bootstrap: { link: ["."] } },
    { bootstrap: { copy: ["."] } },
    { env: { template: "." } },
    { env: { template: ".env.example", target: "." } }
  ])("rejects the repository root as a bootstrap path (%j)", async (options) => {
    const repoPath = tempDir("acp-boot-repo-");
    const worktreePath = tempDir("acp-boot-wt-");
    writeFile(repoPath, ".env.example", "A=test\n");
    const config = AcpProjectConfigSchema.parse({ version: 1, ...options });
    await expect(new WorktreeBootstrapManager().apply({ repoPath, worktreePath, config }))
      .rejects.toThrow("Path must point inside the repository, not the repository root: .");
  });

  it("rejects root unlink during cleanup", async () => {
    const worktreePath = tempDir("acp-boot-wt-");
    const config = AcpProjectConfigSchema.parse({ version: 1, bootstrap: { link: ["."] } });
    await expect(new WorktreeBootstrapManager().cleanup({ worktreePath, config }))
      .rejects.toThrow("Path must point inside the repository, not the repository root: .");
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  it("blocks linking a directory containing a nested denied file and refuses denied env.template", async () => {
    const repoPath = tempDir("acp-boot-repo-");
    const worktreePath = tempDir("acp-boot-wt-");
    writeFile(repoPath, "shared/.env", "SECRET=prod-value\n");
    writeFile(repoPath, ".env.example", "SECRET=test-default\n");
    const boot = new WorktreeBootstrapManager();

    const linkCfg = AcpProjectConfigSchema.parse({
      version: 1,
      bootstrap: { link: ["shared"] },
      env: { template: ".env.example", target: "shared/.env", denyPaths: ["custom.secret"] }
    });
    const res = await boot.apply({ repoPath, worktreePath, config: linkCfg });
    expect(res.linkedPaths).toEqual([]);
    expect(res.warnings.some((w) => w.includes("shared/.env"))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, "shared/.env"))).toBe(true);

    const tplCfg = AcpProjectConfigSchema.parse({
      version: 1,
      env: { template: ".env", target: ".env" }
    });
    await expect(boot.apply({ repoPath, worktreePath, config: tplCfg })).rejects.toThrow(/env\.template/i);
  });

  it.each([
    ["vendor", ["vendor/secrets"]],
    ["vendor", ["/vendor/secrets/"]],
    ["vendor", ["secrets"]],
    ["vendor/", ["vendor/secrets"]],
    ["vendor/secrets/deep", ["vendor/secrets"]],
    ["node_modules", ["node_modules/zz-private"]]
  ])("neither links nor copies its way into a denied directory (link %s, deny %j)", async (link, denyPaths) => {
    const repoPath = tempDir("acp-boot-repo-");
    const worktreePath = tempDir("acp-boot-wt-");
    // More entries than the scan of a dependency directory reads below its top level.
    for (let i = 0; i < 600; i++) writeFile(repoPath, `${link.split("/")[0]}/a/${i}.txt`, "");
    writeFile(repoPath, "vendor/secrets/deep/k.txt", "S");
    writeFile(repoPath, "node_modules/zz-private/k.txt", "S");
    const boot = new WorktreeBootstrapManager();
    const parse = (bootstrap: object) => AcpProjectConfigSchema.parse({ version: 1, bootstrap, env: { denyPaths } });
    const linked = await boot.apply({ repoPath, worktreePath, config: parse({ link: [link] }) });
    expect(linked.linkedPaths).toEqual([]);
    expect(linked.warnings).toEqual([expect.stringMatching(/^Blocked linking/)]);
    expect(fs.readdirSync(worktreePath)).toEqual([]);
    await boot.apply({ repoPath, worktreePath, config: parse({ copy: [link] }) });
    expect(fs.existsSync(path.join(worktreePath, "vendor/secrets"))).toBe(false);
    expect(fs.existsSync(path.join(worktreePath, "node_modules/zz-private"))).toBe(false);
  });

  it.each(["vendor", "venv", ".venv", "node_modules"])("links %s with bundled certificates, but not with an .env file or a denied directory", async (name) => {
    const repoPath = tempDir("acp-boot-repo-");
    const boot = new WorktreeBootstrapManager();
    const apply = (denyPaths: string[] = []) => boot.apply({ repoPath, worktreePath: tempDir("acp-boot-wt-"),
      config: AcpProjectConfigSchema.parse({ version: 1, bootstrap: { link: [name] }, env: { denyPaths } }) });
    writeFile(repoPath, `${name}/certifi/cacert.pem`, "CERT");
    writeFile(repoPath, `${name}/tornado/test.key`, "TEST");
    const linked = await apply();
    expect(linked.linkedPaths).toEqual([name]);
    expect(linked.warnings).toEqual([expect.stringMatching(/certifi\/cacert\.pem[^]*tornado\/test\.key/)]);
    expect((await apply(["certifi"])).linkedPaths).toEqual([]);
    writeFile(repoPath, `${name}/certifi/.env`, "S=1");
    expect((await apply()).warnings).toEqual([expect.stringContaining(`${name}/certifi/.env`)]);
  });

  it.each(["*.key", "vendor/keys/*.key", "**/*.key"])("does not exempt a bundled file the user denied (%s)", async (pattern) => {
    const repoPath = tempDir("acp-boot-repo-");
    writeFile(repoPath, "vendor/keys/prod.key", "S");
    const apply = (link: string) => new WorktreeBootstrapManager().apply({ repoPath, worktreePath: tempDir("acp-boot-wt-"),
      config: AcpProjectConfigSchema.parse({ version: 1, bootstrap: { link: [link] }, env: { denyPaths: [pattern] } }) });
    for (const link of ["vendor/keys", "vendor"]) {
      expect(await apply(link)).toMatchObject({ linkedPaths: [], warnings: [expect.stringContaining("vendor/keys/prod.key")] });
    }
  });

  it("still refuses certificates outside dependency directories", async () => {
    const repoPath = tempDir("acp-boot-repo-");
    writeFile(repoPath, "shared/prod.pem", "S");
    const config = AcpProjectConfigSchema.parse({ version: 1, bootstrap: { link: ["shared"] } });
    expect((await new WorktreeBootstrapManager().apply({ repoPath, worktreePath: tempDir("acp-boot-wt-"), config })).linkedPaths).toEqual([]);
  });

  it("refuses an env.template below a denied directory", async () => {
    const repoPath = tempDir("acp-boot-repo-");
    writeFile(repoPath, "secrets/env.txt", "S=1\n");
    const config = AcpProjectConfigSchema.parse({ version: 1, env: { template: "secrets/env.txt", denyPaths: ["/secrets"] } });
    await expect(new WorktreeBootstrapManager().apply({ repoPath, worktreePath: tempDir("acp-boot-wt-"), config }))
      .rejects.toThrow(/env\.template/);
  });

  it("copies allowed files while filtering nested denied files and reports missing sources", async () => {
    const repoPath = tempDir("acp-boot-repo-");
    const worktreePath = tempDir("acp-boot-wt-");
    writeFile(repoPath, "assets/nested/data.txt", "allowed");
    writeFile(repoPath, "assets/nested/.env", "secret");
    writeFile(repoPath, "assets/nested/.env.example", "sample");
    writeFile(repoPath, "assets/prod.pem", "secret");
    const config = AcpProjectConfigSchema.parse({
      version: 1, bootstrap: { copy: ["assets", "missing-copy"], link: ["missing-link"] },
      env: { template: "missing-template" }
    });
    const res = await new WorktreeBootstrapManager().apply({ repoPath, worktreePath, config });
    expect(res.copiedPaths).toEqual(["assets"]);
    expect(res.warnings).toHaveLength(3);
    expect(res.injectedEnvPath).toBeNull();
    expect(fs.readFileSync(path.join(worktreePath, "assets/nested/data.txt"), "utf8")).toBe("allowed");
    expect(fs.existsSync(path.join(worktreePath, "assets/nested/.env.example"))).toBe(true);
    expect(fs.existsSync(path.join(worktreePath, "assets/nested/.env"))).toBe(false);
    expect(fs.existsSync(path.join(worktreePath, "assets/prod.pem"))).toBe(false);
  });

  it("collects nested secrets recursively on both sides and only exempts the worktree env target", async () => {
    const repoPath = tempDir("acp-boot-repo-");
    const worktreePath = tempDir("acp-boot-wt-");
    const boot = new WorktreeBootstrapManager();
    const denied = [".env", "apps/api/.env.local", "apps/api/nested/.env", "packages/ui/prod.key"];
    for (const root of [repoPath, worktreePath]) {
      for (const rel of denied) writeFile(root, rel, "secret");
      writeFile(root, ".env.example", "sample");
    }
    expect(boot.collectDeniedAbsPaths(repoPath, worktreePath, null).sort()).toEqual(
      [repoPath, worktreePath].flatMap((root) => denied.map((rel) => path.resolve(root, rel))).sort()
    );
    const config = AcpProjectConfigSchema.parse({ version: 1, env: { template: ".env.example", target: "apps\\api\\.env.local" } });
    const res = await boot.apply({ repoPath, worktreePath, config: null });
    expect(res.deniedAbsPaths).toHaveLength(8);
    expect(boot.collectDeniedAbsPaths(repoPath, worktreePath, config)).not.toContain(path.resolve(worktreePath, "apps/api/.env.local"));
    expect(boot.collectDeniedAbsPaths(repoPath, worktreePath, config)).toContain(path.resolve(repoPath, "apps/api/.env.local"));
  });

  it("renders taskEnv into overrides and passes it to prepare and cleanup commands", async () => {
    const repoPath = tempDir("acp-boot-repo-");
    const worktreePath = tempDir("acp-boot-wt-");
    writeFile(repoPath, ".env.example", "A=1\n");
    const dump = (file: string) => ({
      command: process.execPath,
      args: ["-e", `require('fs').writeFileSync('${file}', process.env.ACP_TEST_DB ?? 'unset')`]
    });
    const config = AcpProjectConfigSchema.parse({
      version: 1,
      bootstrap: { prepareCommands: [dump("prepare.txt")], cleanupCommands: [dump("cleanup.txt")] },
      env: { template: ".env.example", target: ".env", overrides: { DB: "${ACP_TEST_DB}", KEEP: "${OTHER}-${constructor}" } }
    });
    const taskEnv = { ACP_TEST_DB: "C:\\data\\$&\\test.db" };
    const boot = new WorktreeBootstrapManager();

    await boot.apply({ repoPath, worktreePath, config, allowCommands: true, taskEnv });
    const injected = fs.readFileSync(path.join(worktreePath, ".env"), "utf8");
    expect(injected).toContain(`DB=${taskEnv.ACP_TEST_DB}\n`);
    expect(injected).toContain("KEEP=${OTHER}-${constructor}\n");
    expect(fs.readFileSync(path.join(worktreePath, "prepare.txt"), "utf8")).toBe(taskEnv.ACP_TEST_DB);
    await boot.cleanup({ worktreePath, config, allowCommands: true, taskEnv });
    expect(fs.readFileSync(path.join(worktreePath, "cleanup.txt"), "utf8")).toBe(taskEnv.ACP_TEST_DB);
  });

  it("caps collected denied paths at 500", () => {
    const repoPath = tempDir("acp-boot-repo-");
    const worktreePath = tempDir("acp-boot-wt-");
    for (let i = 0; i < 251; i++) {
      writeFile(repoPath, `.env.${i}`, "secret");
      writeFile(worktreePath, `.env.${i}`, "secret");
    }
    expect(new WorktreeBootstrapManager().collectDeniedAbsPaths(repoPath, worktreePath, null)).toHaveLength(500);
  });
});
