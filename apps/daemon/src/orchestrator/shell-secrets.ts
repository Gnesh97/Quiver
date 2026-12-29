import crypto from "node:crypto";

// Whether a shell command reads a secret file or writes into one. Deliberately coarse: a line that names
// a reader and then a secret file asks, however it is quoted. Following a shell's quoting rules missed
// reads, and an extra question costs less than a missed one.

// The ">" of "=>" and "->" is not a redirect.
const READER = /(?<![=-])>|(?<![\w.-])(?:tee|set-content|out-file|cat|type|get-content|read-file|head|tail|sed|copy|cp|open|curl|wget|invoke-webrequest)(?:\.exe)?(?=\s|<)/i;
// `process.env` is a property read by code; after a path separator it is a file.
const SECRET = /(?<!(?<![\\/])\b(?:process|import\.meta|Deno))\.env(?![\w-])|\.(?:pem|key)(?![\w.(-])/i;

export function readsSecretFile(command: string): boolean {
  return command.split(/\r?\n/).some((line) => {
    const reader = READER.exec(line);
    return reader !== null && SECRET.test(line.slice(reader.index));
  });
}

/** Stable SHA-256 identity of a shell command independent of redaction or truncation. */
export function hashShellCommand(command: string): string {
  return crypto.createHash("sha256").update(command.trim().replace(/\r\n?/g, "\n")).digest("hex");
}
