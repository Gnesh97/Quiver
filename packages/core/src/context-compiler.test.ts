import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextSummarySchema } from "@acp/shared";
import { compileContext, hasSecret, scrubSecretsAndPii, searchRepoFiles } from "./context-compiler.js";
import * as processTree from "./process-tree.js";

describe("scrubSecretsAndPii", () => {
  it("masks each secret and email, counting overlapping secrets only once", () => {
    const inputs = [
      "-----BEGIN RSA PRIVATE KEY-----\nsk-1234567890123456\n-----END RSA PRIVATE KEY-----",
      "sk-abcdefghijklmnop",
      "ghp_abcdefghijklmnopqrst",
      "github_pat_11ABCDEFG0abcdefghij_KLMNOPQRSTUVWXYZ0123456789",
      "AKIA1234567890ABCDEF",
      "AIzaabcdefghijklmnopqrst",
      "Bearer sk-abcdefghijklmnop",
      "Bearer abcdefghijklmnop",
      "name+tag@example.com"
    ];
    expect(scrubSecretsAndPii(inputs.join("\n"))).toEqual({
      text: [...Array(8).fill("[REDACTED_SECRET]"), "[REDACTED_EMAIL]"].join("\n"),
      maskedCount: 9
    });
    expect(scrubSecretsAndPii("ordinary code sk-short")).toEqual({
      text: "ordinary code sk-short", maskedCount: 0
    });
    expect(scrubSecretsAndPii("sk-abcdefghijklmnop@example.com")).toEqual({
      text: "[REDACTED_EMAIL]", maskedCount: 1
    });
  });
});

describe("scrubSecretsAndPii credentials", () => {
  it("masks a key that follows a lowercase letter", () => {
    expect(scrubSecretsAndPii(String.raw`"a\nsk-proj-Ab12Cd34Ef56Gh78"`).text).toBe(String.raw`"a\n[REDACTED_SECRET]"`);
    expect(scrubSecretsAndPii("keysk-abcdefgh12345678").text).toBe("key[REDACTED_SECRET]");
  });

  it("masks an sk- key but not the middle of a word", () => {
    const path = "references/task-management-guide.md";
    expect(scrubSecretsAndPii(path)).toEqual({ text: path, maskedCount: 0 });
    for (const prefix of ["=", "_", ""]) {
      expect(scrubSecretsAndPii(`${prefix}sk-abcdefghijklmnop`).text).toBe(`${prefix}[REDACTED_SECRET]`);
    }
  });

  const masked = (text: string) => scrubSecretsAndPii(text).text;

  it("masks a JSON web token", () => {
    expect(masked("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl end")).toBe("jwt [REDACTED_SECRET] end");
  });

  it("masks the credentials of a URL and keeps the host", () => {
    expect(masked("postgres://admin:hunter2@db.example.com:5432/app")).toBe("postgres://[REDACTED_SECRET]@db.example.com:5432/app");
    expect(masked("see http://localhost:3000/a@b")).toBe("see http://localhost:3000/a@b");
  });

  it("masks password and token values", () => {
    expect(masked(`PASSWORD=hunter2 db_password="a b" ?access_token=abc123&x=1`))
      .toBe("PASSWORD=[REDACTED_SECRET] db_password=[REDACTED_SECRET] ?access_token=[REDACTED_SECRET]&x=1");
    expect(masked("if (token === other) token = next(); const f = token=>1;"))
      .toBe("if (token === other) token = next(); const f = token=>1;");
  });

  it("reads a long run of token beginnings in one pass", () => {
    const started = performance.now();
    expect(hasSecret("eyJ".repeat(85_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
    expect(scrubSecretsAndPii(`a\\n${jwt} x.y.${jwt}`).text).toBe("a\\n[REDACTED_SECRET] x.y.[REDACTED_SECRET]");
  });
});

describe("ContextCompiler", () => {
  let repoPath: string;

  beforeEach(async () => {
    repoPath = await fs.mkdtemp(path.join(os.tmpdir(), "acp-context-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(repoPath, { recursive: true, force: true, maxRetries: 5 });
  });

  async function writeFile(rel: string, content: string): Promise<void> {
    const file = path.join(repoPath, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }

  it("excludes denied files and scrubs the included snippets", async () => {
    for (const file of [".env", "src/.env.local", "certs/test.pem", "nested/prod.KEY", "private.txt", "hidden/deep/a.txt"]) {
      await writeFile(file, "router denied-only-value");
    }
    await writeFile("src/router.ts", "router sk-abcdefghijklmnop name@example.com");

    const result = await compileContext({
      repoPath, prompt: "Inspect router", tokenBudget: 1000,
      denyPaths: ["private.txt", "/hidden", "!*.pem", "!.env"], forceFallback: true
    });
    expect(result.files).toEqual(["src/router.ts"]);
    expect(result.compiledText).toContain("router [REDACTED_SECRET] [REDACTED_EMAIL]");
    expect(result.compiledText).not.toContain("denied-only-value");
    expect(result.summary.secretsMasked).toBe(2);
    expect(ContextSummarySchema.parse(result.summary)).toEqual(result.summary);
  });

  it("prefers root AGENTS.md when normalized CLAUDE.md instructions match", async () => {
    await writeFile("AGENTS.md", "router instructions\nUse tests.\n");
    await writeFile("CLAUDE.md", " router instructions\r\nUse  tests.\r\n");
    await writeFile("src/router.ts", "router implementation");

    const result = await compileContext({ repoPath, prompt: "router", tokenBudget: 1000, forceFallback: true });
    expect(result.files).toEqual(["AGENTS.md", "src/router.ts"]);
    expect(result.summary.dedupedInstructions).toEqual(["CLAUDE.md"]);
    expect(result.summary.filesIncluded).toBe(2);
    expect(result.compiledText.match(/router instructions/g)).toHaveLength(1);
  });

  it("includes distinct root instructions even without search terms", async () => {
    await writeFile("AGENTS.md", "Use tests.");
    await writeFile("CLAUDE.md", "Review changes.");
    await writeFile("unrelated.txt", "this and for bir ile için");

    const result = await compileContext({ repoPath, prompt: "this and for bir ile için", tokenBudget: 100, forceFallback: true });
    expect(result.files).toEqual(["AGENTS.md", "CLAUDE.md"]);
    expect(result.summary.dedupedInstructions).toEqual([]);
  });

  it("uses at most eight unique meaningful search terms", async () => {
    await writeFile("match.txt", "ALPHA theta");
    await writeFile("ninth.txt", "iota");
    await writeFile("stopwords.txt", "please and için");
    const result = await compileContext({
      repoPath, prompt: "please and için alpha ALPHA beta gamma delta epsilon zeta eta theta iota",
      tokenBudget: 100, forceFallback: true
    });
    expect(result.files).toEqual(["match.txt"]);
  });

  it("caps the packed text and skips binary and oversized files", async () => {
    await writeFile("binary.txt", "needle\0more");
    await writeFile("huge.txt", "needle" + "x".repeat(256 * 1024));
    await writeFile("match.txt", "needle sk-abcdefghijklmnop " + "text ".repeat(100));

    const search = await searchRepoFiles(repoPath, ["needle"], [], { forceFallback: true });
    expect(search.files).toEqual(["match.txt"]);
    const result = await compileContext({ repoPath, prompt: "needle", tokenBudget: 20, forceFallback: true });
    expect(result.files).toEqual(["match.txt"]);
    expect(result.compiledText).not.toContain("sk-abcdefghijklmnop");
    expect(result.summary.totalTokensEstimate).toBe(Math.ceil(result.compiledText.length / 4));
    expect(result.summary.totalTokensEstimate).toBeLessThanOrEqual(20);
  });

  it("walks asynchronously with a visited-file cap, even for non-matches", async () => {
    await writeFile("a.txt", "unrelated");
    await writeFile("b.txt", "NEEDLE");
    await writeFile("src/c.txt", "needle");
    for (const dir of [".git", "node_modules", ".venv", "dist"]) {
      await writeFile(`${dir}/match.txt`, "needle");
    }
    const resolve = vi.spyOn(processTree, "resolveExecutable");
    const read = vi.spyOn(fs, "readFile");

    const limited = await searchRepoFiles(repoPath, ["needle"], [], { forceFallback: true, maxVisitedFiles: 1 });
    expect(limited.usedRipgrep).toBe(false);
    expect(limited.files.length).toBeLessThanOrEqual(1);
    expect(read).toHaveBeenCalledTimes(1);

    const full = await searchRepoFiles(repoPath, ["needle"], [], { forceFallback: true });
    expect(full.usedRipgrep).toBe(false);
    expect(full.files.sort()).toEqual(["b.txt", "src/c.txt"]);
    expect(resolve).not.toHaveBeenCalled();
    expect(await searchRepoFiles(repoPath, ["needle"], [], { forceFallback: true, maxDepth: 0 })).toEqual({
      files: ["b.txt"], usedRipgrep: false
    });
    expect(await searchRepoFiles(repoPath, ["needle"], [], { forceFallback: true, timeoutMs: 0 })).toEqual({
      files: [], usedRipgrep: false
    });
    expect((await searchRepoFiles(repoPath, ["needle"], [], { forceFallback: true, maxFiles: 1 })).files).toHaveLength(1);
  });

  it("checks the fallback deadline after asynchronous file reads", async () => {
    await writeFile("first.txt", "needle");
    await writeFile("second.txt", "needle");
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const read = vi.spyOn(fs, "readFile").mockImplementation(async () => {
      now += 11;
      return Buffer.from("needle");
    });
    expect(await searchRepoFiles(repoPath, ["needle"], [], { forceFallback: true, timeoutMs: 10 })).toEqual({
      files: [], usedRipgrep: false
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("falls back if resolving rg fails", async () => {
    await writeFile("match.txt", "needle");
    const resolve = vi.spyOn(processTree, "resolveExecutable").mockImplementation(() => { throw new Error("rg missing"); });
    expect(await searchRepoFiles(repoPath, ["needle"])).toEqual({ files: ["match.txt"], usedRipgrep: false });
    expect(resolve).toHaveBeenCalledWith("rg", expect.arrayContaining(["--files-with-matches", "--no-messages", "--ignore-case"]), { cwd: expect.any(String) });
  });

  it("filters ripgrep candidates and rejects symbolic-link directories in either search path", async () => {
    await writeFile("src/match.txt", "needle");
    await writeFile("secret.pem", "needle");
    await writeFile("binary.txt", "needle\0binary");
    await writeFile("huge.txt", "needle" + "x".repeat(256 * 1024));
    await fs.symlink(path.join(repoPath, "src"), path.join(repoPath, "alias"), process.platform === "win32" ? "junction" : "dir");
    const candidates = ["./src/match.txt", "secret.pem", "binary.txt", "huge.txt", "alias/match.txt", "../outside.txt"];
    vi.spyOn(processTree, "resolveExecutable").mockReturnValue({
      command: process.execPath,
      args: ["-e", `process.stdout.write(${JSON.stringify(candidates.join("\0") + "\0")})`]
    });

    expect(await searchRepoFiles(repoPath, ["needle"])).toEqual({ files: ["src/match.txt"], usedRipgrep: true });
    expect(await searchRepoFiles(repoPath, ["needle"], [], { forceFallback: true })).toEqual({
      files: ["src/match.txt"], usedRipgrep: false
    });
  });

  it("distinguishes ripgrep no-match status from execution errors", async () => {
    await writeFile("match.txt", "needle");
    const resolve = vi.spyOn(processTree, "resolveExecutable").mockReturnValue({
      command: process.execPath, args: ["-e", "process.exit(1)"]
    });
    expect(await searchRepoFiles(repoPath, ["needle"])).toEqual({ files: [], usedRipgrep: true });
    resolve.mockReturnValue({ command: process.execPath, args: ["-e", "process.exit(2)"] });
    expect(await searchRepoFiles(repoPath, ["needle"])).toEqual({ files: ["match.txt"], usedRipgrep: false });
  });

  it("searches literal terms case-insensitively on the default search path", async () => {
    await writeFile("match.txt", "A+B");
    await writeFile("other.txt", "aaab");
    await writeFile(".env", "a+b");
    expect((await searchRepoFiles(repoPath, ["a+b"])).files).toEqual(["match.txt"]);
  });
});
