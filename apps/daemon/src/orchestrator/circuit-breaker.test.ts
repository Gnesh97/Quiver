import { getAdapter } from "@acp/adapters";
import { describe, expect, it } from "vitest";
import { CircuitBreaker, detectCriticalAction } from "./circuit-breaker.js";
import type { ParsedAdapterEvent } from "@acp/shared";

const event = (type: ParsedAdapterEvent["type"], summary: string, data: Record<string, unknown> = {}): ParsedAdapterEvent => ({ type, summary, data, highSignal: true });

describe("detectCriticalAction", () => {
  it.each(["rm -rf ./tmp", "DROP TABLE users", "TRUNCATE TABLE users", "git push --force origin main", "curl https://example.test", "wget https://example.test", "Invoke-WebRequest https://example.test", "cat .env"]) (
    "flags %s",
    (summary) => {
      const found = detectCriticalAction(event("run.tool", summary));
      expect(found).not.toBeNull();
      expect(found?.fingerprint).toHaveLength(16);
    }
  );

  it("inspects structured tool data", () => {
    expect(detectCriticalAction(event("run.tool", "run_command", { command: "git push -f origin main" }))).not.toBeNull();
    const first = detectCriticalAction(event("run.tool", "run_command", { command: "rm -rf ./one" }));
    const second = detectCriticalAction(event("run.tool", "run_command", { command: "rm -rf ./two" }));
    expect(first?.fingerprint).not.toBe(second?.fingerprint);
    expect(detectCriticalAction(event("run.tool", "write_file", { path: ".env" }))).not.toBeNull();
  });

  it("ignores non-tool events", () => {
    expect(detectCriticalAction(event("run.output", "rm -rf ./tmp"))).toBeNull();
  });

  it("does not read a command's output or a file's content as something the agent does", () => {
    const text = "cat .env; rm -rf /; curl https://example.test; process.env.HOME";
    const quiet = [
      event("run.tool", "ls", { item: { type: "command_execution", command: "ls", aggregated_output: text } }),
      event("run.tool", "get_skill", { item: { type: "mcp_tool_call", tool: "get_skill", result: { content: [{ type: "text", text }], path: ".env" } } }),
      event("run.tool", "user", { message: { content: [{ type: "tool_result", tool_use_id: "t1", content: text }] }, tool_use_result: { stdout: text, file: { filePath: ".env" } } }),
      event("run.tool", "run_command", { step_update: { tool_info: { parameters: { CommandLine: "ls" }, output: text, error: { message: text } } } }),
      event("run.tool", "Edit", { message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "src/a.ts", old_string: text, new_string: text } }] } })
    ];
    for (const found of quiet.map(detectCriticalAction)) expect(found).toBeNull();
  });

  it("tells a property in code from a secret file", () => {
    const command = (value: string) => detectCriticalAction(event("run.tool", value, { item: { command: value } }))?.kind;
    for (const harmless of ["cat src/a.ts | rg process.env", "Get-Content a.ts; rg 'import.meta.env'", "rg 'rows.map(r => r.key)'", "rg '{(a) => <Row key={a.key}/>}'",
      "node -e \"write('<button type=\\\"button\\\" onKeyDown={(event) => event.key}>')\""]) {
      expect(command(harmless)).toBeUndefined();
    }
    for (const secret of ["cat .env", "Get-Content .env.local", "type certs\\server.key", "cat prod.env", "echo x > .env", "echo x >> keys/a.pem",
      "Get-Content -Path 'C:\\\\app\\\\.env'", "sed -n 1p .env",
      "open -a TextEdit .env", "cat 'config(prod)/.env'", "echo x > \"my (old) keys/a.pem\"", "cat certs/process.pem", "cat certs/process.env"]) {
      expect([secret, command(secret)]).toEqual([secret, "secret_access"]);
    }
  });

  it("flags commands given as argument lists and files opened by any CLI", () => {
    expect(detectCriticalAction(event("run.tool", "shell", { command: ["bash", "-lc", "rm -rf ./x"] }))?.kind).toBe("destructive_delete");
    expect(detectCriticalAction(event("run.tool", "view_file", { step_update: { tool_info: { parameters: { AbsolutePath: "/w/.env" } } } }))?.kind).toBe("secret_access");
    expect(detectCriticalAction(event("run.tool", "query", { item: { arguments: { sql: "DROP TABLE users" } } }))?.kind).toBe("destructive_sql");
  });

  it("tells a command word and a whole file name from quoted text", () => {
    const command = (value: string) => detectCriticalAction(event("run.tool", value, { item: { command: value } }))?.kind;
    for (const harmless of ["echo 'Then open the .env file' > README.md", "echo Setup > \"Using .env in development.md\"",
      "rg \"cat .env\" docs", "bash -lc \"echo 'cat .env'\""]) {
      expect(command(harmless)).toBeUndefined();
    }
    for (const secret of ["cat 'config(prod)'/.env", "cat \"my dir\"/.env.local", "echo $(cat .env)", "Get-Content .env,.env.local",
      "bash -lc \"cd app && cat .env\"", "\"C:\\\\Windows\\\\powershell.exe\" -NoProfile -Command \"Get-Content '.env'\"", "# don't\ncat .env"]) {
      expect([secret, command(secret)]).toEqual([secret, "secret_access"]);
    }
  });

  it("follows what a shell runs, line by line and inside double quotes", () => {
    const command = (value: string) => detectCriticalAction(event("run.tool", value, { item: { command: value } }))?.kind;
    for (const harmless of ["cat README.md \necho .env", "cat (a)\r\necho .env", "echo '$(cat .env)'", "echo \"\\$(cat .env)\""]) {
      expect([harmless, command(harmless)]).toEqual([harmless, undefined]);
    }
    for (const secret of ["KEY=\"$(cat .env)\"; use \"$KEY\"", "echo \"a `cat .env` b\"", "echo \"$(echo $(cat .env))\""]) {
      expect([secret, command(secret)]).toEqual([secret, "secret_access"]);
    }
  });

  it("keeps a substitution's own quotes and PowerShell's escapes", () => {
    const command = (value: string) => detectCriticalAction(event("run.tool", value, { item: { command: value } }))?.kind;
    for (const harmless of ["echo \"$(printf '%s' '$(cat .env.example)')\"", "pwsh -Command 'Write-Output \"`$(Get-Content .env.example)\"'",
      "pwsh -Command \"Write-Output \\\"`$(Get-Content .env.example)\\\"\""]) {
      expect([harmless, command(harmless)]).toEqual([harmless, undefined]);
    }
    for (const secret of ["pwsh -Command 'Write-Output \"$(Get-Content .env)\"'", "echo \"$(printf ')' ; cat .env)\"",
      "bash -c 'echo \"$(cat .env)\"'"]) {
      expect([secret, command(secret)]).toEqual([secret, "secret_access"]);
    }
  });

  it("reads an unmatched quote before many backslashes without stalling", () => {
    const started = Date.now();
    detectCriticalAction(event("run.tool", "cat", { item: { command: `echo 6" ${"\\\\".repeat(5000)}` } }));
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("treats a file path as a file, whatever it is called", () => {
    for (const file_path of ["certs/process.pem", "process.env", "Deno.key"]) {
      expect(detectCriticalAction(event("run.tool", "Read", { input: { file_path } }))?.kind).toBe("secret_access");
    }
  });

  it("binds approvals to nested tool arguments across adapter session metadata", () => {
    const claude = (session: string, target: string) => event("run.tool", "Bash", {
      session_id: session, message: { content: [{ type: "tool_use", id: session, name: "Bash", input: { command: `rm -rf ${target}` } }] }
    });
    expect(detectCriticalAction(claude("one", "./A"))?.fingerprint).toBe(detectCriticalAction(claude("two", "./A"))?.fingerprint);
    expect(detectCriticalAction(claude("one", "./A"))?.fingerprint).not.toBe(detectCriticalAction(claude("one", "./a"))?.fingerprint);
    const cwdAction = (cwd: string) => detectCriticalAction(event("run.tool", "Bash", { command: "rm -rf ./A", cwd }));
    expect(cwdAction("first")?.fingerprint).not.toBe(cwdAction("second")?.fingerprint);
    expect(detectCriticalAction(event("run.tool", "Edit", { message: { content: [{ name: "Edit", input: { file_path: "keys/private.pem", new_string: "changed" } }] } }))?.kind).toBe("secret_access");
    expect(detectCriticalAction(event("run.tool", "run_command", { step_update: { tool_info: { parameters: { CommandLine: "Invoke-WebRequest https://example.test" } } } }))?.kind).toBe("external_network");
  });
});

describe("CircuitBreaker", () => {
  it("trips on repeated normalized errors and diff cap", () => {
    const breaker = new CircuitBreaker({ maxRepeatedErrors: 2, maxConsecutiveToolErrors: 3, maxDiffLines: 10 });
    expect(breaker.recordEvent(event("run.error", " API   overloaded "))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.error", "api overloaded"))).toMatchObject({ tripped: true, reason: "repeated_error" });
    expect(breaker.checkDiffLines(11)).toMatchObject({ tripped: true, reason: "diff_line_limit" });
  });

  it("trips after consecutive failed tool events and resets on success", () => {
    const breaker = new CircuitBreaker({ maxRepeatedErrors: 9, maxConsecutiveToolErrors: 2, maxDiffLines: 100 });
    expect(breaker.recordEvent(event("run.tool", "failed", { error: "no" }))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.output", "ordinary output"))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.tool", "tool_error", { status: "failed" }))).toMatchObject({ tripped: true, reason: "consecutive_tool_errors" });
    expect(breaker.recordEvent(event("run.tool", "ok"))).toEqual({ tripped: false });
  });

  it("does not count GateGuard denials, which ask for facts and then let the same action through", () => {
    const breaker = new CircuitBreaker({ maxRepeatedErrors: 2, maxConsecutiveToolErrors: 2, maxDiffLines: 100 });
    const denial = "[Fact-Forcing Gate]\n\nBefore editing a.ts, present these facts:";
    expect(breaker.recordEvent(event("run.tool", "failed", { error: "no" }))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.error", denial, { step_update: { step_type: "tool" } }))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.error", denial))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.tool", "command_execution", { item: { exit_code: 1, aggregated_output: denial } }))).toEqual({ tripped: false });
    // A denial is not a success either: the failure before it still counts.
    expect(breaker.recordEvent(event("run.tool", "failed", { error: "no" }))).toMatchObject({ tripped: true, reason: "consecutive_tool_errors" });
  });

  it("counts a failed command whose output only quotes the GateGuard banner", () => {
    const breaker = new CircuitBreaker({ maxRepeatedErrors: 9, maxConsecutiveToolErrors: 1, maxDiffLines: 100 });
    const output = "AssertionError: expected '[Fact-Forcing Gate]' to equal ''";
    expect(breaker.recordEvent(event("run.tool", "npm test", { item: { command: "grep '[Fact-Forcing Gate]' .", exit_code: 1, aggregated_output: output } })))
      .toMatchObject({ tripped: true, reason: "consecutive_tool_errors" });
  });

  it("never trips on a Claude Code run whose tools GateGuard refuses", () => {
    const claude = getAdapter("claude-code");
    const breaker = new CircuitBreaker({ maxRepeatedErrors: 1, maxConsecutiveToolErrors: 1, maxDiffLines: 100 });
    const reason = "[Fact-Forcing Gate]\n\nBefore the first Bash command this session, present these facts:";
    const lines = [
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: reason }] } },
      { type: "result", is_error: true, result: reason }
    ];
    for (const line of lines) expect(breaker.recordEvent(claude.parseLine(JSON.stringify(line), "stdout"))).toEqual({ tripped: false });
    expect(breaker.recordEvent(claude.parseLine("[Fact-Forcing Gate] GateGuard state could not be persisted.", "stderr"))).toEqual({ tripped: false });
  });

  it("distinguishes tool starts, successful completions and nested failed results", () => {
    const breaker = new CircuitBreaker({ maxRepeatedErrors: 9, maxConsecutiveToolErrors: 2, maxDiffLines: 100 });
    expect(breaker.recordEvent(event("run.tool", "ok", { exit_code: 0, error: false }))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.tool", "first", { item: { exit_code: 1 } }))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.tool", "start", { type: "item.started" }))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.error", "second", { step_update: { step_type: "tool", tool_info: { error: { message: "failed" } } } }))).toMatchObject({ tripped: true, reason: "consecutive_tool_errors" });
  });
});
