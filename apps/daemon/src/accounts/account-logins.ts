import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pty from "node-pty";
import { appendMembership, generateAccountId, killProcessTree, resolveExecutable, type ProvidersConfigLoader } from "@acp/core";
import type {
  AccountLoginAdapter, AccountLoginStartResponse, AccountLoginWsMessage, ProviderMembershipConfig, StartAccountLoginInput
} from "@acp/shared";
import { accountEnv, profileHomeOf, type ProviderPool } from "../orchestrator/provider-pool.js";

export interface AccountLoginSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readyState?: number;
}

interface PtyLike {
  pid: number;
  onData(listener: (data: string) => void): void;
  onExit(listener: (event: { exitCode: number }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface AccountLoginsOptions {
  dataDir: string;
  configLoader: ProvidersConfigLoader;
  providerPool: ProviderPool;
  onSynced?: () => void;
  now?: () => number;
  timeoutMs?: number;
  spawnPty?: (command: string, args: string[], opts: {
    name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv;
  }) => PtyLike;
  execCli?: (command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal) => Promise<{
    exitCode: number; stdout: string; stderr: string;
  }>;
}

interface LoginSession extends AccountLoginStartResponse {
  profileDir: string;
  membership: ProviderMembershipConfig;
  timer: NodeJS.Timeout;
  ws: AccountLoginSocket | null;
  term: PtyLike | null;
  ptyReady: boolean;
  pendingResize: { cols: number; rows: number } | null;
  exit: Promise<void> | null;
  probeAbort: AbortController | null;
  probeDone: Promise<unknown> | null;
  status: "running" | "verifying";
  cancelled: boolean;
  cleanup: Promise<void> | null;
  saving: Promise<void> | null;
}

type Verification = { error: string } | { warning?: string };
type LoginResult = Extract<AccountLoginWsMessage, { type: "status" }>;

const duplicateError = "That sign-in is already added.";
const verificationError = "Sign-in was not completed.";
const removeProfileOptions = { recursive: true, force: true, maxRetries: 10, retryDelay: 150 } as const;

function send(ws: AccountLoginSocket | null, message: AccountLoginWsMessage): void {
  if (!ws || (ws.readyState !== undefined && ws.readyState !== 1)) return;
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // The connection might have closed before send.
  }
}

function close(ws: AccountLoginSocket | null, code: number): void {
  try {
    ws?.close(code);
  } catch {
    // The connection might already be closed.
  }
}

function canonicalProfile(dir: string): string {
  let resolved = path.resolve(dir.replace(/^~(?=$|[\\/])/, () => os.homedir()));
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // The configured directory may be missing.
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

interface CodexAccountClaims {
  chatgptAccountId?: string;
  sub?: string;
  email?: string;
}

function readCodexAccountClaims(homeDir: string): CodexAccountClaims | null {
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(homeDir, "auth.json"), "utf8"));
    const token = auth?.tokens?.id_token;
    if (typeof token !== "string") return null;
    const claims = token.split(".")[1];
    if (!claims) return null;
    const payload = JSON.parse(Buffer.from(claims, "base64url").toString("utf8"));
    if (!payload || typeof payload !== "object") return null;
    const chatgptAccountId = payload["https://api.openai.com/auth"]?.chatgpt_account_id;
    const result: CodexAccountClaims = {};
    if (typeof chatgptAccountId === "string" && chatgptAccountId) result.chatgptAccountId = chatgptAccountId;
    if (typeof payload.sub === "string" && payload.sub) result.sub = payload.sub;
    if (typeof payload.email === "string" && payload.email) result.email = payload.email.toLowerCase();
    return Object.keys(result).length > 0 ? result : null;
  } catch {
    return null;
  }
}

function compareCodexClaims(a: CodexAccountClaims, b: CodexAccountClaims): "same" | "different" | "unknown" {
  for (const field of ["chatgptAccountId", "sub", "email"] as const) {
    if (a[field] && b[field]) return a[field] === b[field] ? "same" : "different";
  }
  return "unknown";
}

const execCli: NonNullable<AccountLoginsOptions["execCli"]> = (command, args, env, timeout, signal) =>
  new Promise((resolve) => {
    const child = execFile(
      command,
      args,
      { env, timeout, shell: false, windowsHide: true, encoding: "utf8" },
      (error, stdout, stderr) => {
        signal?.removeEventListener("abort", onAbort);
        resolve({ exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
      }
    );
    const onAbort = () => {
      if (child.pid) void killProcessTree(child.pid, 400).catch(() => {});
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });

export class AccountLogins {
  private active: LoginSession | null = null;

  constructor(private readonly options: AccountLoginsOptions) {}

  get isActive(): boolean {
    return this.active !== null;
  }

  async cleanupPendingProfiles(): Promise<void> {
    const profiles = path.join(this.options.dataDir, "profiles");
    const entries = await fs.promises.readdir(profiles, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const registered = new Set<string>();
    for (const { codexHome, claudeConfigDir } of this.options.configLoader.getConfig().memberships) {
      if (codexHome) registered.add(canonicalProfile(codexHome));
      if (claudeConfigDir) registered.add(canonicalProfile(claudeConfigDir));
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(profiles, entry.name);
      const pending = path.join(dir, ".pending");
      if (dir === this.active?.profileDir || !fs.existsSync(pending)) continue;
      try {
        if (registered.has(canonicalProfile(dir))) {
          await fs.promises.rm(pending, { force: true });
        } else {
          await fs.promises.rm(dir, removeProfileOptions);
        }
      } catch (error) {
        // Leave locked or unwritable profiles for the next startup instead of blocking the daemon.
        console.warn(`[acp-daemon] could not clean pending profile ${entry.name}:`, error);
      }
    }
  }

  start(input: StartAccountLoginInput): AccountLoginStartResponse {
    if (this.active !== null) {
      throw Object.assign(new Error("Another account sign-in is already in progress."), { code: "CONFLICT" });
    }
    const { adapter, label } = input;
    const existing = this.options.configLoader.getConfig().memberships;
    const matching = existing.filter((m) => m.adapter === adapter);
    const preferred = matching.find((m) => m.enabled && this.options.providerPool.getState(m.id)?.healthStatus !== "unavailable")
      ?? matching.find((m) => m.enabled)
      ?? matching[0];
    const binary = preferred?.binary ?? (adapter === "claude-code" ? "claude" : "codex");
    const accountId = generateAccountId(adapter, existing.map((m) => m.id));
    const loginId = `login_${crypto.randomUUID().slice(0, 12)}`;
    const profileDir = path.join(this.options.dataDir, "profiles", accountId);
    if (fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 }) === undefined) {
      throw new Error("The sign-in profile already exists.");
    }
    try {
      fs.writeFileSync(path.join(profileDir, ".pending"), "");
      if (adapter === "codex-cli") {
        fs.writeFileSync(path.join(profileDir, "config.toml"), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
      }
    } catch (error) {
      fs.rmSync(profileDir, removeProfileOptions);
      throw error;
    }
    const membership: ProviderMembershipConfig = {
      id: accountId, adapter, label, binary, priority: 999, concurrencyLimit: 1,
      windowLimit: 1, windowDurationSec: 60, enabled: true,
      ...(adapter === "claude-code" ? { claudeConfigDir: profileDir } : { codexHome: profileDir })
    };
    const timer = setTimeout(() => { void this.cancel(loginId, "Sign-in timed out."); }, this.options.timeoutMs ?? 10 * 60_000);
    const response = { loginId, accountId, adapter, label };
    this.active = {
      ...response, profileDir, membership, timer, ws: null, term: null, ptyReady: false, pendingResize: null,
      exit: null, probeAbort: null, probeDone: null, status: "running", cancelled: false, cleanup: null, saving: null
    };
    return response;
  }

  attach(loginId: string, ws: AccountLoginSocket): void {
    const session = this.active;
    if (!session || session.loginId !== loginId || session.ws !== null || session.cancelled) {
      close(ws, 1008);
      return;
    }
    session.ws = ws;
    try {
      const args = session.adapter === "claude-code" ? ["auth", "login"] : ["login"];
      const executable = resolveExecutable(session.membership.binary, args);
      const term = (this.options.spawnPty ?? pty.spawn)(executable.command, executable.args, {
        env: accountEnv(session.membership), cwd: session.profileDir, name: "xterm-256color", cols: 100, rows: 24
      });
      session.term = term;
      let resolveExit!: () => void;
      session.exit = new Promise<void>((resolve) => { resolveExit = resolve; });
      term.onExit(({ exitCode }) => {
        resolveExit();
        session.term = null;
        if (this.active !== session || session.cancelled || session.status !== "running") return;
        if (exitCode !== 0) {
          void this.cancel(loginId, "Sign-in did not finish.");
        } else {
          void this.verifyAndSave(session);
        }
      });
      term.onData((data) => {
        if (this.active !== session || session.cancelled) return;
        if (!session.ptyReady) {
          session.ptyReady = true;
          const pending = session.pendingResize;
          session.pendingResize = null;
          if (pending && session.term === term && session.status === "running") {
            try {
              term.resize(pending.cols, pending.rows);
            } catch {
              // Ignore ConPTY resize errors when the process exits right as data arrives.
            }
          }
        }
        send(ws, { type: "output", data });
      });
    } catch {
      void this.cancel(loginId, "Could not start the sign-in tool.");
    }
  }

  write(loginId: string, data: string): void {
    const session = this.active;
    if (session?.loginId === loginId && !session.cancelled) session.term?.write(data);
  }

  resize(loginId: string, cols: number, rows: number): void {
    const session = this.active;
    if (!session || session.loginId !== loginId || session.cancelled || session.status !== "running") return;
    if (cols <= 0 || rows <= 0) return;
    if (!session.term || !session.ptyReady) {
      session.pendingResize = { cols, rows };
      return;
    }
    try {
      session.term.resize(cols, rows);
    } catch {
      // Ignore resizes racing with PTY exit.
    }
  }

  onDisconnect(loginId: string): void {
    if (this.active?.loginId === loginId && this.active.status === "running") void this.cancel(loginId);
  }

  async cancel(loginId: string, errorMessage?: string): Promise<boolean> {
    const session = this.active;
    if (!session || session.loginId !== loginId) return false;
    if (session.saving) {
      await session.saving;
      return false;
    }
    await this.discard(session, errorMessage);
    return true;
  }

  async stopAll(): Promise<void> {
    if (this.active) await this.cancel(this.active.loginId);
  }

  private discard(session: LoginSession, error?: string): Promise<void> {
    session.cancelled = true;
    session.cleanup ??= this.cleanUp(session, error);
    return session.cleanup;
  }

  private async cleanUp(session: LoginSession, error?: string): Promise<void> {
    clearTimeout(session.timer);
    session.probeAbort?.abort();
    const { term, exit, probeDone } = session;
    if (term) {
      await killProcessTree(term.pid, 600).catch(() => {});
      try {
        term.kill();
      } catch {
        // The process tree may have already exited.
      }
      let timer: NodeJS.Timeout | undefined;
      if (exit) await Promise.race([exit, new Promise<void>((resolve) => { timer = setTimeout(resolve, 5_000); })]);
      clearTimeout(timer);
    }
    if (probeDone) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([probeDone.catch(() => {}), new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000); })]);
      clearTimeout(timer);
    }
    // Keep the marker for the next startup if the filesystem still refuses removal.
    await fs.promises.rm(session.profileDir, removeProfileOptions).catch(() => {});
    this.finish(session, error ? { type: "status", status: "failed", error } : { type: "status", status: "cancelled" });
  }

  private finish(session: LoginSession, result: LoginResult): void {
    clearTimeout(session.timer);
    this.active = null;
    send(session.ws, result);
    close(session.ws, 1000);
  }

  private probe(session: LoginSession, membership: ProviderMembershipConfig, args: string[]) {
    const executable = resolveExecutable(membership.binary, args);
    const run = (this.options.execCli ?? execCli)(executable.command, executable.args, accountEnv(membership), 10_000, session.probeAbort?.signal);
    session.probeDone = run;
    return run;
  }

  private async claudeStatus(session: LoginSession, membership: ProviderMembershipConfig): Promise<{ email: string | null; org: string | null } | null> {
    try {
      const { exitCode, stdout } = await this.probe(session, membership, ["auth", "status"]);
      if (exitCode !== 0) return null;
      const status = JSON.parse(stdout);
      if (status?.loggedIn !== true) return null;
      return {
        email: typeof status.email === "string" ? status.email.toLowerCase() : null,
        org: typeof status.orgId === "string" ? status.orgId : null
      };
    } catch {
      return null;
    }
  }

  private async verifyClaude(session: LoginSession): Promise<Verification> {
    const account = await this.claudeStatus(session, session.membership);
    if (!account) return { error: verificationError };
    let incomplete = false;
    for (const membership of this.options.configLoader.getConfig().memberships) {
      if (session.cancelled) return {};
      if (membership.adapter !== "claude-code") continue;
      const existing = await this.claudeStatus(session, membership);
      if (!existing?.email) {
        incomplete = true;
      } else if (account.email === existing.email && (!account.org || !existing.org || account.org === existing.org)) {
        return { error: duplicateError };
      }
    }
    return !account.email || incomplete
      ? { warning: "Could not verify whether another Claude account uses the same sign-in." }
      : {};
  }

  private async verifyCodex(session: LoginSession): Promise<Verification> {
    const { exitCode } = await this.probe(session, session.membership, ["login", "status"]);
    if (exitCode !== 0) return { error: verificationError };
    if (session.cancelled) return {};
    const claims = readCodexAccountClaims(session.profileDir);
    let incomplete = false;
    for (const membership of this.options.configLoader.getConfig().memberships) {
      if (membership.adapter !== "codex-cli") continue;
      const home = profileHomeOf(membership);
      const existing = home ? readCodexAccountClaims(home) : null;
      if (!claims || !existing) {
        incomplete = true;
        continue;
      }
      const compared = compareCodexClaims(claims, existing);
      if (compared === "same") return { error: duplicateError };
      if (compared === "unknown") incomplete = true;
    }
    return !claims || incomplete
      ? { warning: "Could not verify whether another Codex account uses the same sign-in." }
      : {};
  }

  private async verifyAndSave(session: LoginSession): Promise<void> {
    session.status = "verifying";
    session.probeAbort = new AbortController();
    send(session.ws, { type: "status", status: "verifying" });
    const verification = await (session.adapter === "claude-code" ? this.verifyClaude(session) : this.verifyCodex(session))
      .catch((): Verification => ({ error: verificationError }));
    session.probeAbort = null;
    session.probeDone = null;
    if (this.active !== session || session.cancelled) return;
    if ("error" in verification) {
      await this.discard(session, verification.error);
      return;
    }
    // Once the YAML write starts, cancellation waits for its result to keep the profile and membership together.
    session.saving = this.save(session, verification.warning);
    await session.saving;
  }

  private async save(session: LoginSession, warning?: string): Promise<void> {
    const { accountId: id, label, adapter, profileDir } = session;
    try {
      await appendMembership(this.options.configLoader.filePath, { id, adapter, label, binary: session.membership.binary, profileDir });
    } catch {
      await this.discard(session, "Could not save the signed-in account.");
      return;
    }
    await fs.promises.rm(path.join(profileDir, ".pending"), { force: true }).catch(() => {});
    try {
      if (!this.options.configLoader.reload()) throw new Error();
      this.options.providerPool.syncConfig();
      this.options.onSynced?.();
      void this.options.providerPool.runHealthChecks().catch(() => {});
    } catch {
      this.finish(session, { type: "status", status: "failed", error: "Account was saved, but could not be synchronized." });
      return;
    }
    this.finish(session, { type: "status", status: "succeeded", account: { id, label, adapter }, ...(warning ? { warning } : {}) });
  }
}
