import fs from "node:fs";
import path from "node:path";

const CONFIG_FILES = ["providers.yaml", "routing.yaml", "skills.yaml"];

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
    if (!fs.existsSync(target)) fs.copyFileSync(path.join(defaultsDir, name), target);
  }
}
