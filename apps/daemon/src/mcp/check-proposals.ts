import { randomUUID } from "node:crypto";
import path from "node:path";
import { ProcessError, resolveExecutable, runProcess, scrubSecretsAndPii } from "@acp/core";
import { ProposeCheckInputSchema, type CheckProposal, type ProposeCheckInput, type Workspace, type WsServerMessage } from "@acp/shared";

const MAX_CHECKS = 20;
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "fish", "cmd", "powershell", "pwsh", "wsl", "env", "exec", "eval"]);

interface CheckProposalDeps {
  getWorkspace: (id: string) => Workspace | null;
  isChatRunning: (chatSessionId: string) => boolean;
  shareResult: (chatSessionId: string, summary: string) => void | Promise<void>;
  onBroadcast: (message: WsServerMessage) => void;
}

function checkError(code: "BAD_REQUEST" | "NOT_FOUND" | "CONFLICT", message: string): Error {
  return Object.assign(new Error(message), { code });
}

function isShellWrapper(command: string): boolean {
  const name = path.win32.basename(command).toLowerCase().replace(/\.(exe|com|cmd|bat)$/, "");
  return SHELL_WRAPPERS.has(name);
}

function boundedOutput(text: string, maxBytes: number): string {
  const scrubbed = scrubSecretsAndPii(text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    "[REDACTED_SECRET]")).text;
  return new TextDecoder().decode(Buffer.from(scrubbed).subarray(0, maxBytes), { stream: true });
}

export class CheckProposalService {
  private readonly chats = new Map<string, CheckProposal[]>();
  private readonly active = new Map<AbortController, { chatSessionId: string; promise: Promise<CheckProposal> }>();
  private stopping = false;

  constructor(private readonly deps: CheckProposalDeps) {}

  list(chatSessionId: string): CheckProposal[] {
    return [...(this.chats.get(chatSessionId) ?? [])];
  }

  propose(chatSessionId: string, workspaceId: string, input: ProposeCheckInput): CheckProposal {
    const parsed = ProposeCheckInputSchema.safeParse(input);
    if (!parsed.success || parsed.data.command.some((arg) => arg.includes("\0"))) {
      throw checkError("BAD_REQUEST", "A check requires a valid command and reason with no NUL arguments.");
    }
    const { command, reason } = parsed.data;
    if (isShellWrapper(command[0]!)) throw checkError("BAD_REQUEST", "Shell wrappers are not allowed in check commands.");
    const checks = this.chats.get(chatSessionId) ?? [];
    if (checks.length >= MAX_CHECKS) {
      const resolved = checks.findIndex((check) => check.resolvedAt !== null);
      if (resolved < 0) throw checkError("CONFLICT", "This chat already has 20 unresolved checks.");
      checks.splice(resolved, 1);
    }

    const check: CheckProposal = {
      id: randomUUID(), chatSessionId, workspaceId, command, reason: scrubSecretsAndPii(reason).text,
      status: "pending", exitCode: null, output: null, createdAt: new Date().toISOString(), resolvedAt: null
    };
    checks.push(check);
    this.chats.set(chatSessionId, checks);
    return this.publish(check);
  }

  async run(chatSessionId: string, checkId: string): Promise<CheckProposal> {
    if (this.stopping) throw checkError("CONFLICT", "Check service is shutting down.");
    const pending = this.requirePending(chatSessionId, checkId);
    if (this.deps.isChatRunning(chatSessionId)) throw checkError("CONFLICT", "Chat session is running.");
    const workspace = this.deps.getWorkspace(pending.workspaceId);
    if (!workspace) throw checkError("NOT_FOUND", "Workspace not found.");

    const running = this.replace(pending, { status: "running" });
    const controller = new AbortController();
    const completion = this.execute(running, workspace.rootPath, controller.signal);
    this.active.set(controller, { chatSessionId, promise: completion });
    try {
      return await completion;
    } finally {
      this.active.delete(controller);
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const controller of this.active.keys()) controller.abort();
    await Promise.allSettled(Array.from(this.active.values(), (entry) => entry.promise));
  }

  private async execute(running: CheckProposal, cwd: string, signal: AbortSignal): Promise<CheckProposal> {
    const { chatSessionId } = running;
    let exitCode: number | null = null;
    let output: string;
    try {
      const [command, ...args] = running.command;
      const executable = resolveExecutable(command!, args, { cwd });
      if (isShellWrapper(executable.command)) throw new Error("The executable resolves to a shell wrapper.");
      // runProcess uses a shell-free, hidden child and terminates its process tree on timeout.
      const { stdout, stderr } = await runProcess(executable.command, executable.args, { cwd, timeoutMs: 60_000, signal });
      output = [stdout, stderr].filter(Boolean).join("\n");
      exitCode = 0;
    } catch (error) {
      if (error instanceof ProcessError) {
        exitCode = /^\d+$/.test(error.reason) ? Number(error.reason) : null;
        output = [error.stdout, error.stderr, exitCode === null ? `Check process failed (${error.reason}).` : ""].filter(Boolean).join("\n");
      } else {
        output = error instanceof Error ? error.message : "Check could not be started.";
      }
    }

    const patch = {
      status: exitCode === 0 ? "completed" : "failed",
      exitCode, output: boundedOutput(output, 16_384), resolvedAt: new Date().toISOString()
    } as const;
    if (!this.chats.get(chatSessionId)?.includes(running)) return { ...running, ...patch };
    const check = this.replace(running, patch);
    try {
      const result = exitCode === null ? check.status : `${check.status} (exit ${exitCode})`;
      await this.deps.shareResult(chatSessionId, boundedOutput(`Check ${result}: ${check.reason}\n${check.output}`, 4_096));
    } catch {
      // The chat can become unavailable while the check result is being shared.
    }
    return check;
  }

  dismiss(chatSessionId: string, checkId: string): CheckProposal {
    return this.replace(this.requirePending(chatSessionId, checkId), {
      status: "dismissed", resolvedAt: new Date().toISOString()
    });
  }

  clearChat(chatSessionId: string): void {
    for (const [controller, entry] of this.active.entries()) {
      if (entry.chatSessionId === chatSessionId) controller.abort();
    }
    this.chats.delete(chatSessionId);
  }

  private requirePending(chatSessionId: string, checkId: string): CheckProposal {
    const check = this.chats.get(chatSessionId)?.find(({ id }) => id === checkId);
    if (!check) throw checkError("NOT_FOUND", "Check proposal not found.");
    if (check.status !== "pending") throw checkError("CONFLICT", "Check proposal is no longer pending.");
    return check;
  }

  private replace(previous: CheckProposal, patch: Partial<CheckProposal>): CheckProposal {
    const checks = this.chats.get(previous.chatSessionId)!;
    const check = { ...previous, ...patch };
    checks[checks.indexOf(previous)] = check;
    return this.publish(check);
  }

  private publish(check: CheckProposal): CheckProposal {
    this.deps.onBroadcast({ kind: "chat.check.updated", check });
    return check;
  }
}
