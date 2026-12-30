import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG_FILES = ["providers.yaml", "routing.yaml", "skills.yaml"];
export const START_CONFIG_SUFFIX = ".acp.json";

/**
 * Files of the daemon that no CLI may touch: the database holds every approval, runs/ the MCP tokens of other sessions,
 * the start configs say how to clean up a worktree, and providers.yaml in the config dir names the binaries it executes.
 */
export function daemonPrivatePaths(dataDir: string): string[] {
  const worktrees = path.resolve(dataDir, "worktrees");
  const dirs = fs.existsSync(worktrees) ? fs.readdirSync(worktrees, { withFileTypes: true }).filter((entry) => entry.isDirectory()) : [];
  const startConfigs = dirs.flatMap(({ name }) => fs.readdirSync(path.join(worktrees, name))
    .filter((file) => file.endsWith(START_CONFIG_SUFFIX)).map((file) => path.join(worktrees, name, file)));
  const files = ["acp.sqlite", "acp.sqlite-wal", "acp.sqlite-shm", "runtime.json", "daemon.lock", "daemon.log", "desktop-connection.bin", "runs", "vault-snapshots"]
    .map((name) => path.resolve(dataDir, name));
  const configDir = path.resolve(resolveConfigDir(process.env, resolveDefaultsDir(process.env)));
  return [...files, configDir, ...startConfigs];
}

/** ACP_DEFAULTS_DIR in the packaged app, else the repo's config/. */
export function resolveDefaultsDir(env: NodeJS.ProcessEnv): string {
  return env.ACP_DEFAULTS_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..", "config");
}

export function resolveConfigDir(env: NodeJS.ProcessEnv, defaultsDir: string): string {
  return env.ACP_CONFIG_DIR || defaultsDir;
}

function danglingSymlinkTarget(linkPath: string): string | null {
  let current = linkPath;
  for (let hop = 0; hop < 16; hop++) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return hop > 0 ? current : null;
    }
    if (!stat.isSymbolicLink()) return null;
    current = path.resolve(path.dirname(current), fs.readlinkSync(current));
  }
  return null;
}

/** Copies the shipped defaults into the user's config directory. A file that is already there holds user edits. */
export function seedConfig(configDir: string, defaultsDir: string): void {
  // Without a separate config directory there is nothing to seed, and a missing file stays the loaders' concern.
  if (path.resolve(configDir) === path.resolve(defaultsDir)) return;
  fs.mkdirSync(configDir, { recursive: true });
  for (const name of CONFIG_FILES) {
    const target = path.join(configDir, name);
    if (fs.existsSync(target)) continue;
    // A dangling symlink may point at a target moved to .bak by an interrupted save; never replace the link with defaults.
    const dest = danglingSymlinkTarget(target);
    if (dest !== null) {
      const targetBackup = `${dest}.bak`;
      if (fs.existsSync(targetBackup)) {
        // Restore from a fresh copy so target and backup keep separate inodes (POSIX rename on hard links is a no-op).
        const temp = `${dest}.${crypto.randomUUID()}.tmp`;
        fs.copyFileSync(targetBackup, temp);
        try {
          fs.linkSync(temp, dest);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        } finally {
          fs.rmSync(temp, { force: true });
        }
      }
      continue;
    }
    // Renamed into place: half a file would be kept as the user's own on the next start.
    const temp = `${target}.tmp`;
    // A save that died between moving the file aside and putting the new one in leaves only the backup.
    const backup = `${target}.bak`;
    fs.copyFileSync(fs.existsSync(backup) ? backup : path.join(defaultsDir, name), temp);
    fs.renameSync(temp, target);
  }
}
