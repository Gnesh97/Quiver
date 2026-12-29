const shortVersions = ["node", "pnpm", "npm"];
const longVersions = [...shortVersions, "python", "python3", "rustc", "cargo", "git", "rg"];

const inspectRules = [
  ...shortVersions.map((command) => command + " -v"),
  ...longVersions.map((command) => command + " --version"),
  "go version"
];

export const LEAD_READONLY_ALLOW_RULES: readonly string[] = ["Bash", "PowerShell"].flatMap(
  (shell) => inspectRules.map((rule) => shell + "(" + rule + ")")
);

export function isReadOnlyInspectCommand(cmd: string): boolean {
  if (/[^a-zA-Z0-9 \t-]/.test(cmd)) return false;
  return inspectRules.includes(cmd.trim().replace(/[ \t]+/g, " "));
}
