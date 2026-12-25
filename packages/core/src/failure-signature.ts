import crypto from "node:crypto";
import { scrubSecretsAndPii } from "./context-compiler.js";

const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
// A folder name may hold one space ("John Doe"); more would swallow the words after a path.
const SEGMENT = String.raw`[^\\/\s:*?"'<>|()]+(?: [^\\/\s:*?"'<>|()]+)?`;
const ABSOLUTE_PATH = new RegExp(String.raw`(?:\b[A-Za-z]:[\\/]|\\\\|(?<![\w.<>\\/:-])\/)(?:${SEGMENT}[\\/])*[^\\/\s:*?"'<>|()]*`, "g");

/** Control and format characters; line breaks and tabs stay. */
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}]/gu;
/** Passing tests and what a package runner adds: neither says what went wrong. */
const NOISE = /^(?:✓|√|PASS\b)|ELIFECYCLE|^npm (?:ERR!|error)|^Command failed:/;

/** The same failure of the same check gets the same signature in any work folder. */
export function failureSignature(input: { name: string; command: string; output: string }): { signature: string; title: string; sample: string } | null {
  const plain = input.output.replace(ANSI, "").replace(/\r\n?/g, "\n").replace(HIDDEN, "");
  const text = scrubSecretsAndPii(plain).text.trim();
  if (!text) return null;
  const all = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const own = all.filter((line) => !NOISE.test(line));
  const lines = own.length ? own : all;
  const line = lines.find((l) => /error|fail|exception/i.test(l)) ?? lines.at(-1)!;
  const normalized = line
    .replace(ABSOLUTE_PATH, "<path>")
    .replace(/\b[0-9a-f]{7,}\b/gi, "<hex>")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ");
  return {
    signature: crypto.createHash("sha1").update(`${input.name}\n${input.command}\n${normalized}`).digest("hex").slice(0, 16),
    title: line.replace(ABSOLUTE_PATH, "<path>").slice(0, 120),
    sample: text.replace(ABSOLUTE_PATH, "<path>").slice(-1500)
  };
}
