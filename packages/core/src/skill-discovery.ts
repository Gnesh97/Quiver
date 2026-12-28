import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliSkill, ProviderMembershipConfig } from "@acp/shared";
import { scrubSecretsAndPii } from "./context-compiler.js";
import { readSkillDir } from "./skill-package.js";

/** The skills the CLIs have in their own folders. Nothing here writes. */

export interface CliSkillRoot {
  root: string;
  /** The CLIs that read this folder by themselves. */
  adapters: string[];
  /** Set on a codex or claude folder: only accounts with this home read it. */
  profileHome?: string;
}

export interface DiscoveredSkill extends CliSkill {
  /** The CLI folders it shows up in. */
  roots: string[];
  /** Its paths in those folders; some may be links to `realPath`. */
  entries: string[];
}

/** Where a skill is, before anything in it is read. */
export type LocatedSkill = Omit<DiscoveredSkill, "name" | "description" | "error" | "hash">;

/** `~` is expanded here because no shell reads providers.yaml. */
export function resolveCliHome(dir: string, home: string): string {
  return path.resolve(dir.replace(/^~(?=$|[\\/])/, () => home));
}

const pathKey = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);

function profileHomes(dirs: (string | undefined)[], fallback: string, home: string): string[] {
  const resolved = dirs.map((own) => resolveCliHome(own ?? fallback, home));
  const keys = resolved.map(pathKey);
  return resolved.filter((_, index) => keys.indexOf(keys[index]!) === index);
}

export function cliSkillRoots(
  memberships: ProviderMembershipConfig[],
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): CliSkillRoot[] {
  const codexHomes = profileHomes(
    [undefined, ...memberships.filter((m) => m.adapter === "codex-cli").map((m) => m.codexHome)],
    env.CODEX_HOME ?? path.join(home, ".codex"),
    home
  );
  const claudeHomes = profileHomes(
    [undefined, ...memberships.filter((m) => m.adapter === "claude-code").map((m) => m.claudeConfigDir)],
    env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude"),
    home
  );
  return [
    ...claudeHomes.map((profileHome) => ({ root: path.join(profileHome, "skills"), adapters: ["claude-code"], profileHome })),
    ...codexHomes.map((profileHome) => ({ root: path.join(profileHome, "skills"), adapters: ["codex-cli"], profileHome })),
    { root: path.join(home, ".agents", "skills"), adapters: ["codex-cli", "antigravity-cli"] },
    ...["skills", path.join("config", "skills"), path.join("antigravity-cli", "skills")].map((rest) => ({
      root: path.join(home, ".gemini", rest),
      adapters: ["antigravity-cli"]
    }))
  ];
}

type Entry = { root: CliSkillRoot; entry: string; realPath: string };

/** The folders and links under one root. Dot folders belong to the CLI, not to the user. */
async function entriesOf(root: CliSkillRoot): Promise<Entry[]> {
  const names = await fs.promises.readdir(root.root).catch(() => []);
  const entries = await Promise.all(
    names.sort().map(async (name): Promise<Entry | null> => {
      if (name.startsWith(".")) return null;
      const entry = path.join(root.root, name);
      // A dangling link has neither a stat nor a real path; it is listed with its error.
      const stat = await fs.promises.stat(entry).catch(() => null);
      if (stat && !stat.isDirectory()) return null;
      const realPath = await fs.promises.realpath(entry).catch(() => entry);
      return { root, entry, realPath };
    })
  );
  return entries.filter((entry) => entry !== null);
}

/** One skill per real folder, however many CLI folders link to it. Reads no package. */
export async function locateCliSkills(roots: CliSkillRoot[]): Promise<LocatedSkill[]> {
  const folders = new Map<string, Entry[]>();
  for (const entry of (await Promise.all(roots.map(entriesOf))).flat()) {
    const key = pathKey(entry.realPath);
    folders.set(key, [...(folders.get(key) ?? []), entry]);
  }
  return [...folders.values()].map((found) => ({
    path: found[0]!.entry,
    realPath: found[0]!.realPath,
    nativeAdapters: [...new Set(found.flatMap((item) => item.root.adapters))],
    roots: [...new Set(found.map((item) => item.root.root))],
    entries: [...new Set(found.map((item) => item.entry))],
    choice: "pending"
  }));
}

/** As `locateCliSkills`, with the name and description of each, or why it cannot be read. */
export async function discoverCliSkills(roots: CliSkillRoot[]): Promise<DiscoveredSkill[]> {
  return Promise.all(
    (await locateCliSkills(roots)).map(async (located): Promise<DiscoveredSkill> => {
      try {
        const { name, description, hash } = await readSkillDir(located.realPath);
        return { ...located, name, description: scrubSecretsAndPii(description).text, hash, error: null };
      } catch (err: unknown) {
        const error = scrubSecretsAndPii(err instanceof Error ? err.message : String(err)).text;
        return { ...located, name: path.basename(located.path), description: "", error };
      }
    })
  );
}
