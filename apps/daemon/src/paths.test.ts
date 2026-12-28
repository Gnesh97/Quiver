import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { atomicRewriteFile } from "@acp/core";
import { daemonPrivatePaths } from "./orchestrator/run-orchestrator.js";
import { resolveConfigDir, resolveDefaultsDir, seedConfig } from "./paths.js";

const names = ["providers.yaml", "routing.yaml", "skills.yaml"];

describe("config paths", () => {
  let root: string;
  let defaults: string;
  let cfg: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-paths-"));
    defaults = path.join(root, "defaults");
    cfg = path.join(root, "user", "config");
    fs.mkdirSync(defaults);
    for (const name of names) fs.writeFileSync(path.join(defaults, name), `default ${name}`);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("uses ACP_CONFIG_DIR when set, else the defaults", () => {
    expect(resolveConfigDir({ ACP_CONFIG_DIR: cfg }, defaults)).toBe(cfg);
    expect(resolveConfigDir({}, defaults)).toBe(defaults);
  });

  it("is private to the daemon, by its own absolute path only", () => {
    const repoConfig = resolveDefaultsDir({});
    expect(fs.existsSync(path.join(repoConfig, "providers.yaml"))).toBe(true);
    const dataDir = path.join(root, "data");
    try {
      for (const [env, expected] of [["", repoConfig], [cfg, cfg]] as const) {
        vi.stubEnv("ACP_CONFIG_DIR", env);
        vi.stubEnv("ACP_DEFAULTS_DIR", "");
        expect(daemonPrivatePaths(dataDir)).toContain(expected);
      }
      // An agent working on this repo edits config/ in its worktree, which no deny rule covers.
      vi.stubEnv("ACP_CONFIG_DIR", "");
      const worktreeConfig = path.join(path.dirname(repoConfig), "data", "worktrees", "ws", "task", "config");
      const covers = (denied: string) => worktreeConfig === denied || worktreeConfig.startsWith(denied + path.sep);
      expect(daemonPrivatePaths(path.join(path.dirname(repoConfig), "data")).filter(covers)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("seeds missing files and never overwrites user edits", () => {
    fs.mkdirSync(cfg, { recursive: true });
    fs.writeFileSync(path.join(cfg, "routing.yaml"), "edited");
    seedConfig(cfg, defaults);
    expect(fs.readFileSync(path.join(cfg, "routing.yaml"), "utf8")).toBe("edited");
    expect(fs.readFileSync(path.join(cfg, "providers.yaml"), "utf8")).toBe("default providers.yaml");
    expect(fs.readFileSync(path.join(cfg, "skills.yaml"), "utf8")).toBe("default skills.yaml");
  });

  it("brings back the backup when a save died before the new file was in place", () => {
    fs.mkdirSync(cfg, { recursive: true });
    fs.writeFileSync(path.join(cfg, "routing.yaml.bak"), "edited");
    seedConfig(cfg, defaults);
    expect(fs.readFileSync(path.join(cfg, "routing.yaml"), "utf8")).toBe("edited");
  });

  it("replaces what an interrupted copy left behind and never shows a partial file", () => {
    fs.mkdirSync(cfg, { recursive: true });
    fs.writeFileSync(path.join(cfg, "providers.yaml.tmp"), "def");
    fs.rmSync(path.join(defaults, "routing.yaml"));
    const rename = vi.spyOn(fs, "renameSync");
    try {
      expect(() => seedConfig(cfg, defaults)).toThrow(/ENOENT/);
      expect(rename).toHaveBeenCalledOnce();
    } finally {
      rename.mockRestore();
    }
    expect(fs.readdirSync(cfg)).toEqual(["providers.yaml"]);
    expect(fs.readFileSync(path.join(cfg, "providers.yaml"), "utf8")).toBe("default providers.yaml");
  });

  it("creates the config directory on first run", () => {
    seedConfig(cfg, defaults);
    expect(fs.readdirSync(cfg).sort()).toEqual(names);
  });

  it("leaves the defaults directory alone when it is the config directory", () => {
    fs.rmSync(path.join(defaults, "skills.yaml"));
    seedConfig(defaults, defaults);
    expect(fs.existsSync(path.join(defaults, "skills.yaml"))).toBe(false);
  });

  it("restores a dangling symlink target from its backup instead of replacing the link with defaults", async () => {
    fs.mkdirSync(cfg, { recursive: true });
    const externalDir = path.join(root, "external");
    fs.mkdirSync(externalDir);
    const externalTarget = path.join(externalDir, "providers.yaml");
    fs.writeFileSync(`${externalTarget}.bak`, "user providers");
    const linkPath = path.join(cfg, "providers.yaml");

    let realSymlink = false;
    try {
      fs.symlinkSync(externalTarget, linkPath, "file");
      realSymlink = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
    }

    if (realSymlink) {
      seedConfig(cfg, defaults);
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(externalTarget, "utf8")).toBe("user providers");
    } else {
      const realLstat = fs.lstatSync;
      const realReadlink = fs.readlinkSync;
      const lstatSpy = vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
        if (String(p) === linkPath) return { isSymbolicLink: () => true } as fs.Stats;
        return realLstat(p, opts);
      }) as typeof fs.lstatSync);
      const readlinkSpy = vi.spyOn(fs, "readlinkSync").mockImplementation(((p: fs.PathLike) => {
        if (String(p) === linkPath) return externalTarget;
        return realReadlink(p);
      }) as typeof fs.readlinkSync);
      try {
        seedConfig(cfg, defaults);
        expect(fs.readFileSync(externalTarget, "utf8")).toBe("user providers");
      } finally {
        lstatSpy.mockRestore();
        readlinkSpy.mockRestore();
      }
    }
    const targetIno = fs.statSync(externalTarget).ino;
    const backupIno = fs.statSync(`${externalTarget}.bak`).ino;
    if (targetIno !== 0 && backupIno !== 0) expect(targetIno).not.toBe(backupIno);
    await atomicRewriteFile({
      filePath: realSymlink ? linkPath : externalTarget,
      editedMessage: "edited",
      transform: (s) => `${s}\n# rewritten`
    });
    expect(fs.readFileSync(externalTarget, "utf8")).toBe("user providers\n# rewritten");
  });
});
