import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { failureSignature, scrubSecretsAndPii } from "@acp/core";
import type { PlaybookSuggestion, SavePlaybookInput, Task, VerifyCheckResult, WsServerMessage } from "@acp/shared";
import type { InsightStore } from "../db/insight-store.js";
import type { DaemonRepository } from "../db/repository.js";

/** A failure is worth a note once this many different tasks ran into it. */
const MIN_TASKS = 3;
const MAX_CONTENT = 4000;
const SECTION = "## Repeated problems";

export interface PlaybooksDeps {
  repo: DaemonRepository;
  store: InsightStore;
  onBroadcast?: (msg: WsServerMessage) => void;
}

// Backticks after a ``` mark make it inline code, not a fence.
const FENCE = /^ {0,3}(`{3,}(?![^`]*`)|~{3,})/;
/** An opened HTML comment would hide the rest of the file. */
const escapeComments = (text: string) => text.replaceAll("<!--", "\\<!--");

const coded = (code: "NOT_FOUND" | "CONFLICT", message: string) => Object.assign(new Error(message), { code });
const scrub = (text: string) => scrubSecretsAndPii(text).text;

/** Turns a failure that keeps coming back into a note for the next tasks. */
export class Playbooks {
  constructor(private readonly deps: PlaybooksDeps) {}

  /** Never throws: a task must not fail because its failure could not be remembered. */
  record(task: Task, checks: VerifyCheckResult[]): void {
    try {
      let recorded = false;
      for (const check of checks) {
        if (check.ok) continue;
        const found = failureSignature({ name: check.name, command: check.command, output: check.outputTail, worktreePath: task.worktreePath });
        if (!found) continue;
        this.deps.store.addFailure({ workspaceId: task.workspaceId, taskId: task.id, ...found });
        recorded = true;
      }
      if (recorded) this.changed(task.workspaceId);
    } catch (err: unknown) {
      console.error("[acp-daemon] could not record a failed check:", err);
    }
  }

  list(workspaceId: string): PlaybookSuggestion[] {
    return this.deps.store.listRepeated(workspaceId, MIN_TASKS);
  }

  save(workspaceId: string, signature: string, input: SavePlaybookInput): void {
    const { repo, store, onBroadcast } = this.deps;
    this.require(workspaceId, signature);
    const title = scrub(input.title).replace(/\s+/g, " ").trim();
    const content = scrub(input.content).slice(0, MAX_CONTENT);
    if (input.target === "agents") {
      appendToAgents(repo.getWorkspace(workspaceId)!.rootPath, title, content);
      store.setPlaybook(workspaceId, signature, "saved", input.target);
    } else {
      const item = repo.runInTransaction(() => {
        store.setPlaybook(workspaceId, signature, "saved", input.target);
        return repo.createMemoryItem({ workspaceId, kind: "error_fix", title, content });
      });
      onBroadcast?.({ kind: "memory.updated", item });
    }
    this.changed(workspaceId);
  }

  dismiss(workspaceId: string, signature: string): void {
    this.require(workspaceId, signature);
    this.deps.store.setPlaybook(workspaceId, signature, "dismissed", null);
    this.changed(workspaceId);
  }

  private require(workspaceId: string, signature: string): void {
    if (!this.list(workspaceId).some((s) => s.signature === signature)) {
      throw coded("NOT_FOUND", "That repeated problem was already handled");
    }
  }

  private changed(workspaceId: string): void {
    this.deps.onBroadcast?.({ kind: "playbooks.updated", workspaceId });
  }
}

/**
 * The note as it goes into the file. Its own headings and comments are escaped and an open code block is closed,
 * so that it can neither end the section nor swallow what follows.
 */
function noteLines(title: string, content: string): string[] {
  let fence: string | null = null;
  const lines = content.split(/\r\n|\r|\n/).map((line) => {
    const mark = FENCE.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = null;
      return line;
    }
    if (mark) fence = mark;
    // "#" and "##" headings, and the underlines that make a heading of the line above.
    return escapeComments(line).replace(/^( {0,3})(#{1,2}(?:\s|$)|(?:=+|-+)\s*$)/, "$1\\$2");
  });
  return [`### ${escapeComments(title)}`, "", ...lines, ...(fence ? [fence] : [])];
}

/** Where the section of repeated problems ends; null when the file has no such heading. */
function sectionEnd(text: string): number | null {
  let fence: string | null = null;
  let comment = false;
  let inside = false;
  let offset = 0;
  // Where the current paragraph starts, for headings that are underlined; "block" inside a list, quote or table.
  let paragraph: number | "block" | null = null;
  // Each line with its ending, so that the offsets are those of the file.
  for (const raw of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const line = raw.replace(/^\uFEFF/, "").trimEnd();
    const mark = FENCE.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = null;
      paragraph = null;
    } else if (comment || /^ {0,3}<!--/.test(line)) {
      // A comment that starts its line hides headings until the line that closes it.
      comment = !line.includes("-->");
      paragraph = null;
    } else if (mark) {
      fence = mark;
      paragraph = null;
    } else if (inside && /^ {0,3}#{1,2}(\s|$)/.test(line)) {
      return offset;
    } else if (inside && typeof paragraph === "number" && /^ {0,3}(=+|-+)$/.test(line)) {
      return paragraph;
    } else if (line.replace(/^ {1,3}/, "") === SECTION) {
      inside = true;
      paragraph = null;
    } else if (!line || /^ {0,3}(#{1,6}(\s|$)|=+$|-{3,}$)/.test(line)) {
      paragraph = null;
    } else if (/^ {0,3}([-*+>|]|\d+[.)])/.test(line)) {
      paragraph = "block";
    } else if (paragraph === null && !/^( {4}|\t)/.test(line)) {
      paragraph = offset;
    }
    offset += raw.length;
  }
  // Whatever is added after it would not be seen.
  if (comment) throw coded("CONFLICT", "AGENTS.md ends inside an unclosed comment, so it is left alone.");
  return inside ? text.length : null;
}

/** Adds the note to AGENTS.md in the project folder. Everything already in the file stays as it is. */
function appendToAgents(rootPath: string, title: string, content: string): void {
  const file = path.join(rootPath, "AGENTS.md");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw coded("CONFLICT", "AGENTS.md is a link or not a plain file, so it is left alone.");
  let text = "";
  if (stat) {
    try {
      // Any other encoding would come back garbled.
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
    } catch (err: unknown) {
      if (!(err instanceof TypeError)) throw err;
      throw coded("CONFLICT", "AGENTS.md is not saved as UTF-8, so it is left alone.");
    }
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const end = sectionEnd(text);
  const at = end ?? text.length;
  const head = text.slice(0, at);
  const tail = text.slice(at);
  const lines = [...(end === null ? [SECTION, ""] : []), ...noteLines(title, content)];
  // One empty line before the note, and one before whatever follows it.
  const gap = !head.replace(/^\uFEFF/, "") || /\n\r?\n$/.test(head) ? "" : head.endsWith("\n") ? eol : eol + eol;
  const next = head + gap + lines.join(eol) + eol + (tail ? eol + tail : "");

  // Written beside the file and renamed over it: a crash cannot leave half a file, and a link is never written through.
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, next, { encoding: "utf8", flag: "wx", flush: true, mode: stat ? stat.mode & 0o777 : 0o666 });
    if (stat) fs.chmodSync(temp, stat.mode);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
