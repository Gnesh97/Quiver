import { describe, expect, it } from "vitest";
import { AntigravityCliAdapter } from "./antigravity-cli.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { buildCliSettingsPayload } from "./deny-settings.js";

const attachedFolder = "C:\\docs\\ref";
const protectedNames = [".obsidian", ".trash", ".git", ".env"];

describe("attached-folder CLI settings", () => {
  it.each([attachedFolder, `${attachedFolder}\\`])("denies Claude edits under %s", (folder) => {
    const payload = buildCliSettingsPayload("claude-code", [], undefined, [folder]);

    expect(payload).toHaveProperty("permissions.deny", expect.arrayContaining([
      "Edit(/c/docs/ref)", "Edit(/c/docs/ref/**)",
      "Edit(//c/docs/ref)", "Edit(//c/docs/ref/**)"
    ]));
    expect(payload).toHaveProperty("permissions.deny.length", 4);
  });

  it.each(protectedNames)("denies Claude reads and writes to %s", (name) => {
    const payload = buildCliSettingsPayload("claude-code", [`${attachedFolder}\\${name}`]);

    expect(payload).toHaveProperty("permissions.deny", expect.arrayContaining([
      `Read(/c/docs/ref/${name})`,
      `Edit(/c/docs/ref/${name})`,
      `Write(/c/docs/ref/${name})`
    ]));
  });

  it("deduplicates Claude deny rules from repeated paths", () => {
    const protectedPath = `${attachedFolder}\\.git`;
    const single = buildCliSettingsPayload("claude-code", [protectedPath], undefined, [attachedFolder]);
    const repeated = buildCliSettingsPayload("claude-code", [protectedPath, protectedPath], undefined, [
      attachedFolder, attachedFolder
    ]);

    expect(repeated).toEqual(single);
  });

  it("combines Antigravity folder restrictions with read-only MCP permissions", () => {
    const protectedPath = "/docs/ref/.obsidian";
    const payload = buildCliSettingsPayload(
      "antigravity-cli", [protectedPath], { serverName: "acp", readOnly: true }, ["/docs/ref"]
    );

    expect(payload).toHaveProperty("permissions.allow", ["mcp(acp/*)"]);
    expect(payload).toHaveProperty("permissions.deny", expect.arrayContaining([
      "write_file(/docs/ref)", "write_file(/docs/ref/**)",
      "read_file(/docs/ref/.obsidian)", "write_file(/docs/ref/.obsidian)",
      "write_file(*)", "command(*)", "unsandboxed(*)"
    ]));
    expect(payload).toHaveProperty("permissions.deny.length", 7);
  });

  it("returns no Codex settings for path restrictions alone", () => {
    expect(buildCliSettingsPayload("codex-cli", [`${attachedFolder}\\.env`], undefined, [attachedFolder])).toBeNull();
  });
});

describe("attached-folder CLI arguments", () => {
  const input = {
    cwd: "C:\\repo",
    prompt: "--review attached folders",
    addDirs: [attachedFolder, "C:\\docs\\team notes"],
    settingsFile: "C:\\repo\\settings.json"
  };
  const sessionId = "session-1";
  const folderArgs = ["--add-dir", attachedFolder, "--add-dir", "C:\\docs\\team notes"];

  it.each(["Review attached folders", input.prompt])(
    "puts each Claude folder before the prompt separator on start and resume for %s",
    (prompt) => {
      const adapter = new ClaudeCodeAdapter();
      const turn = { ...input, prompt };

      for (const { args } of [adapter.buildCommand(turn), adapter.buildResumeCommand({ ...turn, sessionId })]) {
        expect(args.slice(args.indexOf("--add-dir"))).toEqual([...folderArgs, "--", prompt]);
        expect(args.indexOf("--")).toBe(args.length - 2);
      }
    }
  );

  it("passes Antigravity folders with mode, settings, and the resume conversation", () => {
    const adapter = new AntigravityCliAdapter();
    const base = ["-p", input.prompt, "--output-format", "stream-json", "--mode", "accept-edits", ...folderArgs];
    const settings = ["--settings", input.settingsFile];

    expect(adapter.buildCommand(input).args).toEqual([...base, ...settings]);
    expect(adapter.buildResumeCommand({ ...input, sessionId }).args).toEqual([
      ...base, "--conversation", sessionId, ...settings
    ]);
  });
});
