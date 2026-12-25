import { describe, expect, it } from "vitest";
import { failureSignature } from "./failure-signature.js";

const run = (output: string, name = "test", command = "node check.js") => failureSignature({ name, command, output });

describe("failureSignature", () => {
  it("matches the same error from two work folders", () => {
    const windows = (dir: string) => run(`> check\nError: cannot open C:\\Users\\John Doe\\acp\\worktrees\\${dir}\\src\\a.ts:12:5 (took 31ms)`);
    const posix = (dir: string) => run(`\x1b[31mError: cannot open /home/u/.acp/worktrees/${dir}/src/a.ts:14:9 (took 8ms)\x1b[0m`);
    expect(windows("task_1a2b3c4d")!.signature).toBe(windows("task_9f8e7d6c")!.signature);
    expect(posix("task_1a2b3c4d")!.signature).toBe(posix("task_9f8e7d6c")!.signature);
    expect(windows("task_1a2b3c4d")!.signature).toBe(posix("task_1a2b3c4d")!.signature);
    expect(run("error at commit 1a2b3c4d5e")!.signature).toBe(run("error at commit 99aabbccdd")!.signature);
  });

  it("tells different errors apart", () => {
    const first = run("TypeError: x is not a function")!;
    expect(run("TypeError: y is undefined")!.signature).not.toBe(first.signature);
    expect(run("TypeError: x is not a function", "build")!.signature).not.toBe(first.signature);
    expect(run("TypeError: x is not a function", "test", "node other.js")!.signature).not.toBe(first.signature);
    expect(first.signature).toMatch(/^[0-9a-f]{16}$/);
    expect(first.title).toBe("TypeError: x is not a function");
  });

  it("skips the runner's own summary of the command", () => {
    const wrapped = (reason: string) => run(`${reason}\nCommand failed: node check.js\n${reason}\n`)!;
    expect(wrapped("missing semicolon").title).toBe("missing semicolon");
    expect(wrapped("missing semicolon").signature).not.toBe(wrapped("unused variable").signature);
  });

  it("does not pick a passing test or a wrapper line", () => {
    const found = run([
      "✓ handles the error path", "√ reports a failure", "PASS src/error.test.js",
      "npm ERR! code ELIFECYCLE", " ELIFECYCLE  Test failed. See above for more details.", "Command failed: node check.js",
      "Error: no database"
    ].join("\n"))!;
    expect(found.title).toBe("Error: no database");
    expect(found.sample).toContain("handles the error path");
  });

  it("keeps work folders and hidden characters out of the sample", () => {
    const found = run("Error:\x07 no\u200B data\u202Ebase\r\n\tat /home/u/work/a.ts:1\x1b\nsee http://localhost:3000/health")!;
    expect(found.sample).toBe("Error: no database\n\tat <path>:1\nsee http://localhost:3000/health");
  });

  it("masks a token in the sample", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const found = run(`Error: push refused for ${token}\n${"x".repeat(3000)}\nlast ${token}`)!;
    expect(found.title).not.toContain(token);
    expect(found.sample).not.toContain(token);
    expect(found.sample).toHaveLength(1500);
    expect(found.title.length).toBeLessThanOrEqual(120);
  });

  it("does not group different errors under the suite header", () => {
    const suite = (reason: string) => run(`FAIL src/db.test.ts\n  ● db > connects\n\n    ${reason}\n\nTest Suites: 1 failed, 1 total`)!;
    const found = [
      suite("connect ECONNREFUSED: connection error"),
      suite("Cannot find module 'pg' from 'db.ts'"),
      suite("expect(received).toBe(expected)\n    Expected: \"up\"")
    ];
    expect(new Set(found.map((f) => f.signature)).size).toBe(3);
    expect(found[1]!.title).toBe("Cannot find module 'pg' from 'db.ts'");
    expect(suite("Cannot find module 'pg' from 'db.ts'").signature).toBe(found[1]!.signature);
  });

  it("matches a work folder below a folder name with several spaces", () => {
    const from = (id: string, sep = "\\") => {
      const worktreePath = `C:\\Users\\Jane Mary Doe\\data\\${id}`;
      return failureSignature({ name: "test", command: "node check.js", worktreePath,
        output: `Error: cannot open ${worktreePath.replaceAll("\\", sep)}${sep}a.ts` })!;
    };
    expect(from("task_abcd").signature).toBe(from("task_efab").signature);
    expect(from("task_abcd", "/").signature).toBe(from("task_efab", "/").signature);
    expect(from("task_abcd").sample).not.toContain("task_abcd");
  });

  it("returns null for empty output", () => {
    expect(run("")).toBeNull();
    expect(run(" \n\x1b[0m\n")).toBeNull();
  });
});
