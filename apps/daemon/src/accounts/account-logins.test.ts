import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProvidersConfigLoader } from "@acp/core";
import type { AccountLoginAdapter, AccountLoginWsMessage, ProviderMembershipConfig } from "@acp/shared";
import type { ProviderPool } from "../orchestrator/provider-pool.js";
import { AccountLogins, type AccountLoginsOptions } from "./account-logins.js";

const { appendMembership, killProcessTree } = vi.hoisted(() => ({
  appendMembership: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  killProcessTree: vi.fn(async (_pid: number, _graceMs: number) => {})
}));

vi.mock("@acp/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@acp/core")>(),
  appendMembership,
  generateAccountId: (adapter: AccountLoginAdapter) => `${adapter}-new`,
  killProcessTree,
  resolveExecutable: (command: string, args: string[]) => ({ command, args })
}));
vi.mock("node-pty", () => ({ default: { spawn: vi.fn() } }));

function membership(adapter: AccountLoginAdapter, profileDir?: string): ProviderMembershipConfig {
  return {
    id: `${adapter}-existing`, adapter, label: "Existing account", binary: `${adapter}-tool`, priority: 1,
    concurrencyLimit: 1, windowLimit: 1, windowDurationSec: 60, enabled: true,
    ...(adapter === "claude-code" ? { claudeConfigDir: profileDir } : { codexHome: profileDir })
  };
}

function fakePty() {
  let dataListener: ((data: string) => void) | undefined;
  let exitListener: ((event: { exitCode: number }) => void) | undefined;
  return {
    pid: 45_000,
    onData: (listener: (data: string) => void) => { dataListener = listener; },
    onExit: (listener: (event: { exitCode: number }) => void) => { exitListener = listener; },
    emitData: (data: string) => dataListener?.(data),
    exit: (exitCode: number) => exitListener?.({ exitCode }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(() => exitListener?.({ exitCode: 1 }))
  };
}

function fakeSocket() {
  const messages: AccountLoginWsMessage[] = [];
  const ws = {
    readyState: 1,
    send: vi.fn((data: string) => { messages.push(JSON.parse(data)); }),
    close: vi.fn((_code?: number) => { ws.readyState = 3; })
  };
  return { ws, messages };
}

const fixtures: Array<{ logins: AccountLogins; dataDir: string }> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const { logins, dataDir } of fixtures.splice(0)) {
    await logins.stopAll();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

function setup(makeMemberships: (dir: string) => ProviderMembershipConfig[] = () => [membership("codex-cli")], timeoutMs?: number) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-logins-"));
  const filePath = path.join(dataDir, "providers.yaml");
  fs.writeFileSync(filePath, JSON.stringify({
    version: 1, memberships: makeMemberships(dataDir), errorRules: { rate_limit: [], auth: [], transient: [] }
  }));
  const configLoader = new ProvidersConfigLoader(filePath);
  const pool = { syncConfig: vi.fn(), runHealthChecks: vi.fn(async () => {}), getState: vi.fn(() => null) };
  const onSynced = vi.fn();
  const term = fakePty();
  const spawnPty = vi.fn<NonNullable<AccountLoginsOptions["spawnPty"]>>(() => term);
  const execCli = vi.fn<NonNullable<AccountLoginsOptions["execCli"]>>();
  const logins = new AccountLogins({ dataDir, configLoader, providerPool: pool as unknown as ProviderPool, onSynced, timeoutMs, spawnPty, execCli });
  fixtures.push({ logins, dataDir });
  function start(adapter: AccountLoginAdapter) {
    const login = logins.start({ adapter, label: "New account" });
    return { ...login, profileDir: path.join(dataDir, "profiles", login.accountId) };
  }
  function attach(loginId: string) {
    const connection = fakeSocket();
    logins.attach(loginId, connection.ws);
    return connection;
  }
  return { logins, dataDir, filePath, configLoader, pool, onSynced, term, spawnPty, execCli, start, attach };
}

function claudeResult(email?: string, orgId?: string) {
  return { exitCode: 0, stdout: JSON.stringify({ loggedIn: true, email, orgId }), stderr: "" };
}

function writeCodexAuth(dir: string, account: string, subject: string) {
  fs.mkdirSync(dir, { recursive: true });
  const payload = Buffer.from(JSON.stringify({ sub: subject, "https://api.openai.com/auth": { chatgpt_account_id: account } }));
  fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ tokens: { id_token: `header.${payload.toString("base64url")}.signature` } }));
}

describe("AccountLogins", () => {
  it("allows one active sign-in", () => {
    const { start, logins } = setup();
    start("claude-code");
    expect(logins.isActive).toBe(true);
    expect(() => start("codex-cli")).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  });

  it("removes the profile and fails the session on timeout", async () => {
    vi.useFakeTimers();
    const { start, attach, logins } = setup(undefined, 50);
    const { loginId, profileDir } = start("codex-cli");
    const { messages, ws } = attach(loginId);
    await vi.advanceTimersByTimeAsync(50);
    await logins.stopAll();
    expect(logins.isActive).toBe(false);
    expect(fs.existsSync(profileDir)).toBe(false);
    expect(messages).toEqual([{ type: "status", status: "failed", error: "Sign-in timed out." }]);
    expect(ws.close).toHaveBeenCalledWith(1000);
  });

  it("streams the Claude PTY, verifies the profile and syncs the saved account", async () => {
    const { start, attach, logins, configLoader, filePath, pool, onSynced, term, spawnPty, execCli } = setup();
    const reload = vi.spyOn(configLoader, "reload");
    const { loginId, accountId, profileDir } = start("claude-code");
    const { ws, messages } = attach(loginId);
    const duplicateSocket = fakeSocket();
    logins.attach(loginId, duplicateSocket.ws);
    expect(duplicateSocket.ws.close).toHaveBeenCalledWith(1008);
    expect(spawnPty).toHaveBeenCalledExactlyOnceWith("claude", ["auth", "login"], {
      cwd: profileDir, env: expect.objectContaining({ CLAUDE_CONFIG_DIR: profileDir }), name: "xterm-256color", cols: 100, rows: 24
    });
    logins.write(loginId, "\r");
    logins.resize(loginId, 80, 30);
    expect(term.write).toHaveBeenCalledWith("\r");
    expect(term.resize).not.toHaveBeenCalled();
    term.emitData("Continue in browser");
    expect(term.resize).toHaveBeenCalledWith(80, 30);
    execCli.mockResolvedValueOnce(claudeResult("new@example.test", "org-a"));
    term.exit(0);
    logins.onDisconnect(loginId);
    await vi.waitFor(() => expect(ws.close).toHaveBeenCalledWith(1000));
    expect(execCli).toHaveBeenCalledExactlyOnceWith("claude", ["auth", "status"],
      expect.objectContaining({ CLAUDE_CONFIG_DIR: profileDir }), expect.any(Number), expect.any(AbortSignal));
    expect(messages).toEqual([
      { type: "output", data: "Continue in browser" },
      { type: "status", status: "verifying" },
      { type: "status", status: "succeeded", account: { id: accountId, label: "New account", adapter: "claude-code" } }
    ]);
    expect(appendMembership).toHaveBeenCalledExactlyOnceWith(filePath, {
      id: accountId, adapter: "claude-code", label: "New account", binary: "claude", profileDir
    });
    expect(fs.existsSync(profileDir)).toBe(true);
    expect(fs.existsSync(path.join(profileDir, ".pending"))).toBe(false);
    expect(logins.isActive).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(pool.syncConfig).toHaveBeenCalledTimes(1);
    expect(onSynced).toHaveBeenCalledTimes(1);
    expect(pool.runHealthChecks).toHaveBeenCalledTimes(1);
  });

  it("rejects a case-insensitive Claude email match when the existing org is unknown", async () => {
    const { start, attach, execCli, term, spawnPty } = setup((dir) => [membership("claude-code", path.join(dir, "existing"))]);
    execCli.mockResolvedValueOnce(claudeResult("same@example.test", "org-a"))
      .mockResolvedValueOnce(claudeResult("Same@example.test"));
    const { loginId, profileDir } = start("claude-code");
    const { ws, messages } = attach(loginId);
    term.exit(0);
    await vi.waitFor(() => expect(ws.close).toHaveBeenCalledWith(1000));
    expect(spawnPty.mock.calls[0]?.[0]).toBe("claude-code-tool");
    expect(messages.at(-1)).toEqual({ type: "status", status: "failed", error: "That sign-in is already added." });
    expect(appendMembership).not.toHaveBeenCalled();
    expect(fs.existsSync(profileDir)).toBe(false);
  });

  it.each(["missing new email", "unreadable existing account"])("warns on Claude sign-in with %s", async (scenario) => {
    const { start, attach, execCli, term } = setup(() => [membership("claude-code")]);
    if (scenario === "missing new email") {
      execCli.mockResolvedValueOnce(claudeResult()).mockResolvedValueOnce(claudeResult("other@example.test"));
    } else {
      execCli.mockResolvedValueOnce(claudeResult("new@example.test")).mockRejectedValueOnce(new Error("probe failed"));
    }
    const { ws, messages } = attach(start("claude-code").loginId);
    term.exit(0);
    await vi.waitFor(() => expect(ws.close).toHaveBeenCalledWith(1000));
    expect(appendMembership).toHaveBeenCalledTimes(1);
    expect(messages.at(-1)).toMatchObject({
      type: "status", status: "succeeded", warning: "Could not verify whether another Claude account uses the same sign-in."
    });
  });

  it("saves Codex sign-in with an independent account ID and ignores stderr warnings", async () => {
    const { start, attach, dataDir, term, execCli, spawnPty } = setup((dir) => [membership("codex-cli", path.join(dir, "existing"))]);
    writeCodexAuth(path.join(dataDir, "existing"), "other-account", "same-subject");
    const { loginId, profileDir, accountId } = start("codex-cli");
    expect(fs.readFileSync(path.join(profileDir, "config.toml"), "utf8")).toBe('cli_auth_credentials_store = "file"\n');
    writeCodexAuth(profileDir, "new-account", "same-subject");
    execCli.mockResolvedValueOnce({ exitCode: 0, stdout: "Signed in", stderr: "Missing helper binary" });
    const { ws, messages } = attach(loginId);
    term.exit(0);
    await vi.waitFor(() => expect(ws.close).toHaveBeenCalledWith(1000));
    expect(spawnPty).toHaveBeenCalledExactlyOnceWith("codex-cli-tool", ["login"], expect.objectContaining({
      env: expect.objectContaining({ CODEX_HOME: profileDir })
    }));
    expect(execCli).toHaveBeenCalledExactlyOnceWith("codex-cli-tool", ["login", "status"],
      expect.objectContaining({ CODEX_HOME: profileDir }), expect.any(Number), expect.any(AbortSignal));
    expect(messages.at(-1)).toEqual({
      type: "status", status: "succeeded", account: { id: accountId, label: "New account", adapter: "codex-cli" }
    });
  });

  it("rejects the same Codex account ID even with a different token subject", async () => {
    const { start, attach, dataDir, term, execCli } = setup((dir) => [membership("codex-cli", path.join(dir, "existing"))]);
    writeCodexAuth(path.join(dataDir, "existing"), "same-account", "old-subject");
    const { loginId, profileDir } = start("codex-cli");
    writeCodexAuth(profileDir, "same-account", "new-subject");
    execCli.mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" });
    const { ws, messages } = attach(loginId);
    term.exit(0);
    await vi.waitFor(() => expect(ws.close).toHaveBeenCalledWith(1000));
    expect(messages.at(-1)).toEqual({ type: "status", status: "failed", error: "That sign-in is already added." });
    expect(appendMembership).not.toHaveBeenCalled();
    expect(fs.existsSync(profileDir)).toBe(false);
  });

  it("warns when an existing Codex auth file is unreadable", async () => {
    const { start, attach, term, execCli } = setup((dir) => [membership("codex-cli", path.join(dir, "missing"))]);
    const { loginId, profileDir } = start("codex-cli");
    writeCodexAuth(profileDir, "new-account", "new-subject");
    execCli.mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" });
    const { ws, messages } = attach(loginId);
    term.exit(0);
    await vi.waitFor(() => expect(ws.close).toHaveBeenCalledWith(1000));
    expect(appendMembership).toHaveBeenCalledTimes(1);
    expect(messages.at(-1)).toMatchObject({
      type: "status", status: "succeeded", warning: "Could not verify whether another Codex account uses the same sign-in."
    });
  });

  it("cleans abandoned profiles and preserves registered profiles resolved through an alias", async () => {
    const { logins, dataDir } = setup((dir) => [membership("codex-cli", path.join(dir, "registered-alias")),
      membership("claude-code", path.join(dir, "profiles", "claude"))]);
    const abandoned = path.join(dataDir, "profiles", "abandoned");
    const codex = path.join(dataDir, "profiles", "codex");
    const claude = path.join(dataDir, "profiles", "claude");
    for (const dir of [abandoned, codex, claude]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, ".pending"), "");
      fs.writeFileSync(path.join(dir, "settings"), "keep");
    }
    fs.symlinkSync(codex, path.join(dataDir, "registered-alias"), "junction");
    await logins.cleanupPendingProfiles();
    expect(fs.existsSync(abandoned)).toBe(false);
    for (const dir of [codex, claude]) {
      expect(fs.readdirSync(dir)).toEqual(["settings"]);
    }
  });

  it("shares cancellation cleanup with concurrent callers and socket disconnect", async () => {
    const { start, attach, term, logins } = setup();
    const { loginId, profileDir } = start("codex-cli");
    const { ws, messages } = attach(loginId);
    const cancel = logins.cancel(loginId);
    logins.onDisconnect(loginId);
    expect(await Promise.all([cancel, logins.cancel(loginId)])).toEqual([true, true]);
    expect(killProcessTree).toHaveBeenCalledExactlyOnceWith(term.pid, 600);
    expect(term.kill).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(profileDir)).toBe(false);
    expect(logins.isActive).toBe(false);
    expect(messages).toEqual([{ type: "status", status: "cancelled" }]);
    expect(ws.close).toHaveBeenCalledExactlyOnceWith(1000);
  });

  it("discards a profile when PTY startup throws", async () => {
    const { start, attach, logins, spawnPty } = setup();
    spawnPty.mockImplementationOnce(() => { throw new Error("spawn failed"); });
    const { loginId, profileDir } = start("codex-cli");
    const { ws, messages } = attach(loginId);
    await vi.waitFor(() => expect(ws.close).toHaveBeenCalledWith(1000));
    expect(messages).toEqual([{ type: "status", status: "failed", error: "Could not start the sign-in tool." }]);
    expect(logins.isActive).toBe(false);
    expect(fs.existsSync(profileDir)).toBe(false);
  });

  it("skips saving if cancelled while the verification command is running", async () => {
    const { start, attach, logins, execCli, term } = setup();
    let resolveProbe!: (result: ReturnType<typeof claudeResult>) => void;
    execCli.mockImplementationOnce(() => new Promise((resolve) => { resolveProbe = resolve; }));
    const { loginId, profileDir } = start("claude-code");
    const { messages } = attach(loginId);
    term.exit(0);
    expect(await logins.cancel(loginId)).toBe(true);
    resolveProbe(claudeResult("new@example.test"));
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(appendMembership).not.toHaveBeenCalled();
    expect(fs.existsSync(profileDir)).toBe(false);
    expect(messages.at(-1)).toEqual({ type: "status", status: "cancelled" });
  });

  it("preserves the profile when cancellation overlaps the membership write", async () => {
    const { start, attach, logins, execCli, term } = setup();
    let resolveAppend!: () => void;
    appendMembership.mockImplementationOnce(() => new Promise((resolve) => { resolveAppend = resolve; }));
    execCli.mockResolvedValueOnce(claudeResult("new@example.test"));
    const { loginId, profileDir } = start("claude-code");
    const { messages } = attach(loginId);
    term.exit(0);
    await vi.waitFor(() => expect(appendMembership).toHaveBeenCalledTimes(1));
    const cancel = logins.cancel(loginId);
    resolveAppend();
    expect(await cancel).toBe(false);
    expect(fs.existsSync(profileDir)).toBe(true);
    expect(messages.at(-1)).toMatchObject({ type: "status", status: "succeeded" });
  });
});
