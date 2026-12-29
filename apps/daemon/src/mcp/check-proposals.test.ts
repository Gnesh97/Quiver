import { ProcessError, runProcess } from "@acp/core";
import type { Workspace } from "@acp/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CheckProposalService } from "./check-proposals.js";

vi.mock("@acp/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@acp/core")>(),
  runProcess: vi.fn()
}));

const runProcessMock = vi.mocked(runProcess);
const secret = "sk-1234567890abcdef123456";
const workspace = { id: "workspace", rootPath: process.cwd() } as Workspace;
const input = { command: [process.execPath, "--version"], reason: "Check the Node version" };

function fixture() {
  const isChatRunning = vi.fn(() => false);
  const onBroadcast = vi.fn();
  const shareResult = vi.fn<(chatId: string, summary: string) => Promise<void>>().mockResolvedValue(undefined);
  const service = new CheckProposalService({ getWorkspace: () => workspace, isChatRunning, shareResult, onBroadcast });
  return { service, isChatRunning, shareResult, onBroadcast };
}

beforeEach(() => {
  runProcessMock.mockReset();
});

describe("CheckProposalService", () => {
  it("proposes, lists, runs and broadcasts isolated checks", async () => {
    const { service, shareResult, onBroadcast } = fixture();
    runProcessMock.mockResolvedValue({ stdout: "v24.0.0", stderr: "diagnostic" });
    const pending = service.propose("chat", workspace.id, input);
    expect(pending).toMatchObject({ ...input, status: "pending", output: null, resolvedAt: null });
    expect(service.list("chat")).toEqual([pending]);
    expect(service.list("another-chat")).toEqual([]);
    await expect(service.run("another-chat", pending.id)).rejects.toMatchObject({ code: "NOT_FOUND" });

    const done = await service.run("chat", pending.id);
    expect(done).toMatchObject({ status: "completed", exitCode: 0, output: "v24.0.0\ndiagnostic", resolvedAt: expect.any(String) });
    expect(runProcessMock).toHaveBeenCalledWith(process.execPath, ["--version"], { cwd: workspace.rootPath, timeoutMs: 60_000, signal: expect.any(AbortSignal) });
    expect(onBroadcast.mock.calls.map(([event]) => [event.kind, event.check.status])).toEqual([
      ["chat.check.updated", "pending"], ["chat.check.updated", "running"], ["chat.check.updated", "completed"]
    ]);
    expect(shareResult).toHaveBeenCalledWith("chat", expect.stringContaining("v24.0.0"));
    expect(service.list("chat")).toEqual([done]);
    await expect(service.run("chat", pending.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(() => service.dismiss("chat", pending.id)).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  });

  it("dismisses pending checks and clears all checks for a deleted chat", async () => {
    const { service, onBroadcast } = fixture();
    const dismissible = service.propose("chat", workspace.id, input);
    const dismissed = service.dismiss("chat", dismissible.id);
    expect(dismissed).toMatchObject({ status: "dismissed", resolvedAt: expect.any(String) });
    expect(onBroadcast).toHaveBeenLastCalledWith({ kind: "chat.check.updated", check: dismissed });
    service.clearChat("chat");
    expect(service.list("chat")).toEqual([]);
    expect(() => service.dismiss("chat", dismissible.id)).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  });

  it.each(["bash", "cmd.exe", "powershell.exe", "pwsh", "env", "sh", "/bin/zsh", "C:\\Tools\\BASH.EXE"])("rejects the wrapper %s", (wrapper) => {
    const { service } = fixture();
    expect(() => service.propose("chat", workspace.id, { ...input, command: [wrapper, "--version"] }))
      .toThrow(expect.objectContaining({ code: "BAD_REQUEST" }));
  });

  it("rejects NUL bytes in executable names and arguments", () => {
    const { service } = fixture();
    for (const command of [["fake\0bin"], ["echo", "hello\0world"]]) {
      expect(() => service.propose("chat", workspace.id, { ...input, command }))
        .toThrow(expect.objectContaining({ code: "BAD_REQUEST" }));
    }
  });

  it("evicts the oldest resolved entry and rejects a twenty-first unresolved check", () => {
    const { service } = fixture();
    const checks = Array.from({ length: 20 }, () => service.propose("chat", workspace.id, input));
    expect(() => service.propose("chat", workspace.id, input)).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    service.dismiss("chat", checks[1]!.id);
    service.dismiss("chat", checks[3]!.id);
    const next = service.propose("chat", workspace.id, input);
    const list = service.list("chat");
    expect(list).toHaveLength(20);
    expect(list).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: checks[1]!.id })]));
    expect(list.at(-1)).toBe(next);
  });

  it("rejects runs while the chat is busy and prevents duplicate execution", async () => {
    const { service, isChatRunning, shareResult } = fixture();
    const pending = service.propose("chat", workspace.id, input);
    isChatRunning.mockReturnValue(true);
    await expect(service.run("chat", pending.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(runProcessMock).not.toHaveBeenCalled();
    isChatRunning.mockReturnValue(false);
    let complete!: (output: { stdout: string; stderr: string }) => void;
    runProcessMock.mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
    const running = service.run("chat", pending.id);
    await expect(service.run("chat", pending.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(() => service.dismiss("chat", pending.id)).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    isChatRunning.mockReturnValue(true);
    complete({ stdout: "finished", stderr: "" });
    await expect(running).resolves.toMatchObject({ status: "completed" });
    expect(shareResult).toHaveBeenCalledWith("chat", expect.stringContaining("finished"));
  });

  it("aborts running checks and waits for process cleanup and result delivery on shutdown", async () => {
    const { service, shareResult } = fixture();
    let finish!: () => void;
    runProcessMock.mockImplementation(() => new Promise((_, reject) => {
      finish = () => reject(new ProcessError("check", "aborted", "", ""));
    }));
    const pending = service.propose("chat", workspace.id, input);
    const running = service.run("chat", pending.id);
    const signal = runProcessMock.mock.calls[0]![2]!.signal!;
    let stopped = false;
    const shutdown = service.shutdown().then(() => { stopped = true; });
    expect(signal.aborted).toBe(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    finish();
    await shutdown;
    expect(shareResult).toHaveBeenCalledOnce();
    await expect(running).resolves.toMatchObject({ status: "failed" });
    const next = service.propose("chat", workspace.id, input);
    await expect(service.run("chat", next.id)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("records failed exits and caps combined scrubbed output and the chat summary", async () => {
    const { service, shareResult } = fixture();
    shareResult.mockRejectedValue(new Error("Chat is unavailable"));
    runProcessMock.mockRejectedValue(new ProcessError("check", "7", `${secret}\n`, "user@example.com\n" + "€".repeat(8_000)));
    const pending = service.propose("chat", workspace.id, input);
    const check = await service.run("chat", pending.id);
    expect(check).toMatchObject({ status: "failed", exitCode: 7, output: expect.stringContaining("[REDACTED_EMAIL]") });
    expect(check.output).toContain("[REDACTED_SECRET]");
    expect(check.output).not.toMatch(/user@example\.com|sk-123/);
    expect(Buffer.byteLength(check.output!)).toBeGreaterThan(16_380);
    expect(Buffer.byteLength(check.output!)).toBeLessThanOrEqual(16_384);
    expect(Buffer.byteLength(shareResult.mock.calls[0]![1])).toBeLessThanOrEqual(4096);
  });

  it("keeps a cleared chat empty when a running check finishes", async () => {
    const { service, onBroadcast, shareResult } = fixture();
    runProcessMock.mockResolvedValue({ stdout: "", stderr: "" });
    const pending = service.propose("chat", workspace.id, input);
    const result = service.run("chat", pending.id);
    service.clearChat("chat");
    expect(await result).toMatchObject({ status: "completed" });
    expect(service.list("chat")).toEqual([]);
    expect(onBroadcast).toHaveBeenCalledTimes(2);
    expect(shareResult).not.toHaveBeenCalled();
  });
});
