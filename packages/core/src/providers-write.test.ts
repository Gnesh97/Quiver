import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProvidersFileSchema } from "@acp/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { atomicRewriteFile } from "./atomic-write.js";
import { appendMembership, generateAccountId, type AppendMembershipInput } from "./providers-write.js";

const source = `# Account settings
version: 1
memberships:
  - id: primary # preferred
    adapter: codex-cli
    label: Primary
    binary: codex
    priority: 3
    concurrencyLimit: 4
    windowLimit: 80
    windowDurationSec: 3600
    enabled: false
  - id: secondary
    adapter: codex-cli
    label: Secondary
    binary: codex
    priority: 9
    concurrencyLimit: 1
    windowLimit: 10
    windowDurationSec: 600
errorRules: {}
`;

const codex: AppendMembershipInput = {
  id: "new-codex", adapter: "codex-cli", label: "New account", binary: "codex", profileDir: "/profiles/codex"
};
const claude: AppendMembershipInput = {
  id: "new-claude", adapter: "claude-code", label: "Claude", binary: "claude", profileDir: "/profiles/claude"
};

afterEach(() => vi.restoreAllMocks());

describe("generateAccountId", () => {
  it("uses the adapter prefix and six lowercase hex digits", () => {
    expect(generateAccountId("claude-code", [])).toMatch(/^claude-[0-9a-f]{6}$/);
    expect(generateAccountId("codex-cli", [])).toMatch(/^codex-[0-9a-f]{6}$/);
  });

  it("retries collisions even with a single-use iterator", () => {
    const syncCrypto: { randomBytes(size: number): Buffer } = crypto;
    vi.spyOn(syncCrypto, "randomBytes")
      .mockReturnValueOnce(Buffer.from("abcdef", "hex"))
      .mockReturnValueOnce(Buffer.from("abcdef", "hex"))
      .mockReturnValueOnce(Buffer.from("123456", "hex"));
    expect(generateAccountId("codex-cli", ["codex-abcdef"].values())).toBe("codex-123456");
  });
});

describe("providers.yaml writes", () => {
  let filePath: string;
  const read = () => fs.readFileSync(filePath, "utf8");
  const memberships = () => ProvidersFileSchema.parse(parse(read())).memberships;

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-providers-"));
    filePath = path.join(dir, "providers.yaml");
    fs.writeFileSync(filePath, source);
    return () => fs.rmSync(dir, { recursive: true, force: true });
  });

  it("preserves comments and order, backs up the original and inherits the first matching limits", async () => {
    const before = memberships();
    await appendMembership(filePath, codex);
    expect(read()).toContain("# Account settings");
    expect(read()).toContain("id: primary # preferred");
    expect(fs.readFileSync(`${filePath}.bak`, "utf8")).toBe(source);
    expect(memberships()).toEqual([...before, {
      id: codex.id, adapter: codex.adapter, label: codex.label, binary: codex.binary,
      codexHome: codex.profileDir, enabled: true, priority: 10,
      concurrencyLimit: 4, windowLimit: 80, windowDurationSec: 3600
    }]);
  });

  it("uses fallback limits for the first Claude account", async () => {
    await appendMembership(filePath, claude);
    expect(memberships().at(-1)).toEqual({
      id: claude.id, adapter: claude.adapter, label: claude.label, binary: claude.binary,
      claudeConfigDir: claude.profileDir, enabled: true, priority: 10,
      concurrencyLimit: 2, windowLimit: 50, windowDurationSec: 18000
    });
  });

  it("rejects duplicate IDs and allows a later write", async () => {
    await expect(appendMembership(filePath, { ...claude, id: "primary" })).rejects.toMatchObject({
      code: "CONFLICT", message: "Account primary already exists."
    });
    expect(read()).toBe(source);
    await appendMembership(filePath, claude);
    expect(memberships().at(-1)?.id).toBe(claude.id);
  });

  it("serializes concurrent appends through equivalent paths", async () => {
    const alias = filePath.replace("providers.yaml", `.${path.sep}providers.yaml`);
    await Promise.all([appendMembership(filePath, codex), appendMembership(alias, claude)]);
    const added = memberships().slice(2);
    expect(added.map((m) => m.id).sort()).toEqual([claude.id, codex.id]);
    expect(added.map((m) => m.priority)).toEqual([10, 11]);
  });

  it.each(["memberships: [", "version: 1\nmemberships: []\nerrorRules: {}"])("rejects invalid YAML or schema: %s", async (invalid) => {
    fs.writeFileSync(filePath, invalid);
    await expect(appendMembership(filePath, claude)).rejects.toThrow();
    expect(read()).toBe(invalid);
  });

  it("preserves a concurrent edit and cleans up the temporary file", async () => {
    const edited = source + "# manual edit\n";
    await expect(atomicRewriteFile({
      filePath,
      editedMessage: "Edited",
      transform: async (original) => {
        await fs.promises.writeFile(filePath, edited);
        return original + "# generated\n";
      }
    })).rejects.toMatchObject({ code: "CONFLICT", message: "Edited" });
    expect(read()).toBe(edited);
    expect(fs.readdirSync(path.dirname(filePath))).toEqual(["providers.yaml"]);
  });

  it("keeps the committed append when removing the temp file fails", async () => {
    const realRm = fs.promises.rm;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rmSpy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, opts) => {
      if (String(target).endsWith(".tmp")) {
        throw Object.assign(new Error("locked"), { code: "EPERM" });
      }
      return realRm(target, opts);
    });
    try {
      await appendMembership(filePath, claude);
      expect(memberships().map((m) => m.id)).toContain(claude.id);
      expect(warn).toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
      warn.mockRestore();
    }
  });

  it("never overwrites a file recreated before rollback runs", async () => {
    const recreated = source + "# saved during swap\n";
    const realLink = fs.promises.link;
    const linkSpy = vi.spyOn(fs.promises, "link").mockImplementationOnce(async (existingPath, newPath) => {
      fs.writeFileSync(newPath, recreated);
      return realLink(existingPath, newPath);
    });
    try {
      await expect(appendMembership(filePath, claude)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(read()).toBe(recreated);
      expect(fs.readFileSync(`${filePath}.bak`, "utf8")).toBe(source);
    } finally {
      linkSpy.mockRestore();
    }
  });
});
