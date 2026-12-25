import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG_FILES = ["providers.yaml", "routing.yaml", "skills.yaml"];

/** ACP_DEFAULTS_DIR in the packaged app, else the repo's config/. */
export function resolveDefaultsDir(env: NodeJS.ProcessEnv): string {
  return env.ACP_DEFAULTS_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..", "config");
}

export function resolveConfigDir(env: NodeJS.ProcessEnv, defaultsDir: string): string {
  return env.ACP_CONFIG_DIR || defaultsDir;
}

/** Copies the shipped defaults into the user's config directory. A file that is already there holds user edits. */
export function seedConfig(configDir: string, defaultsDir: string): void {
  // Without a separate config directory there is nothing to seed, and a missing file stays the loaders' concern.
  if (path.resolve(configDir) === path.resolve(defaultsDir)) return;
  fs.mkdirSync(configDir, { recursive: true });
  for (const name of CONFIG_FILES) {
    const target = path.join(configDir, name);
    if (fs.existsSync(target)) continue;
    // Renamed into place: half a file would be kept as the user's own on the next start.
    const temp = `${target}.tmp`;
    // A save that died between moving the file aside and putting the new one in leaves only the backup.
    const backup = `${target}.bak`;
    fs.copyFileSync(fs.existsSync(backup) ? backup : path.join(defaultsDir, name), temp);
    fs.renameSync(temp, target);
  }
}
