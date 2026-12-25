// The license texts of what the installer carries: every third-party package, installed or compiled into the renderer.
import fs from "node:fs";
import path from "node:path";

const readPackage = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
const LICENSE_FILE = /^(licen[cs]e|copying|notice|ofl)([-._].*)?$/i;

/** The folders of a hoisted node_modules, without the workspace's own packages. */
export function installedPackages(dir) {
  return fs.globSync("**/node_modules/{*,@*/*}/package.json", { cwd: dir })
    .map((file) => path.join(dir, path.dirname(file)))
    .filter((found) => !readPackage(found).name.startsWith("@acp/"));
}

/** The package folders behind the module ids of a bundle. Vite's own runtime helpers have virtual ids without a path. */
export function packageDirs(ids, viteDir) {
  const dirs = ids.map((id) => /^\0?(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(id)?.[1]);
  if (ids.some((id) => /^\0(vite\/|commonjsHelpers)/.test(id))) dirs.push(viteDir);
  return [...new Set(dirs.filter(Boolean).map((dir) => path.normalize(dir)))];
}

export function notices(dirs) {
  const entries = new Map();
  for (const dir of dirs) {
    const { name, version, license, author, repository } = readPackage(dir);
    const id = `${name}@${version}`;
    const texts = fs.readdirSync(dir, { withFileTypes: true })
      .filter((file) => file.isFile() && LICENSE_FILE.test(file.name))
      .map((file) => fs.readFileSync(path.join(dir, file.name), "utf8").replaceAll("\r\n", "\n").trim())
      .sort();
    if (texts.length === 0) {
      const who = typeof author === "string" ? author : author?.name;
      const source = typeof repository === "string" ? repository : repository?.url;
      texts.push(["The package ships no license file.", who && `Author: ${who}`, source && `Source: ${source.replace(/^git\+/, "")}`].filter(Boolean).join("\n"));
    }
    // Two copies of one version can differ in what they ship; keep the fuller one.
    const entry = `${id} (${license ?? "no license field"})\n\n${texts.join("\n\n")}`;
    if (entry.length > (entries.get(id)?.length ?? 0)) entries.set(id, entry);
  }
  const rule = `\n\n${"-".repeat(80)}\n\n`;
  return `Third-party software in gnsh-orchestrator${rule}${[...entries.keys()].sort().map((id) => entries.get(id)).join(rule)}\n`;
}
