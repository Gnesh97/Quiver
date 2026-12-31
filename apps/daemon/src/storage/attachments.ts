import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const DOCUMENT = /\.(pdf|txt|md|log|json|ya?ml|csv)$/i;
const WORKSPACE = /^[a-zA-Z0-9_-]+$/;
const ID = /^[0-9a-f]{10}$/;
const ATTACHMENT_REF = /@attachment:([0-9a-f]{10})\/([A-Za-z0-9._-]+)(?![A-Za-z0-9._/\\-])/g;
const RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

export function asciiFileName(name: string): string {
  const base = path.win32.basename(name).normalize("NFKD")
    .replace(/\p{M}/gu, "").replaceAll("ı", "i").replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/\.+$/, "");
  const safe = RESERVED.test(base) ? "_" + base : base;
  if (safe.length <= 100) return safe || "file";
  const ext = path.extname(safe);
  return ext.length > 0 && ext.length < 100
    ? safe.slice(0, 100 - ext.length) + ext
    : safe.slice(0, 100).replace(/\.+$/, "") || "file";
}

function allowed(name: string): boolean {
  return IMAGE.test(name) || DOCUMENT.test(name);
}

function workspaceDir(dataDir: string, workspaceId: string): string {
  if (!WORKSPACE.test(workspaceId) || RESERVED.test(workspaceId)) throw new Error("Invalid workspace ID");
  return path.resolve(dataDir, "attachments", workspaceId);
}

function isDirectory(dir: string): boolean {
  return fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
}

export function saveAttachment(dataDir: string, workspaceId: string, name: string, bytes: Uint8Array): { ref: string; name: string } {
  const safe = asciiFileName(name).replace(/\.{2,}/g, ".");
  if (!allowed(safe)) throw new Error("Unsupported attachment extension");
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new Error("Attachment exceeds 10 MiB");
  const root = workspaceDir(dataDir, workspaceId);
  for (const dir of [path.dirname(root), root]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isDirectory(dir)) throw new Error("Invalid attachment directory");
  }
  for (;;) {
    const id = randomBytes(5).toString("hex");
    const dir = path.join(root, id);
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      fs.writeFileSync(path.join(dir, safe), bytes, { flag: "wx", mode: 0o600 });
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    return { ref: "@attachment:" + id + "/" + safe, name: safe };
  }
}

export function expandAttachmentRefs(text: string, dataDir: string, workspaceId: string): { text: string; dirs: string[]; images: string[] } {
  const dirs = new Set<string>();
  const images = new Set<string>();
  if (!text.includes("@attachment:")) return { text, dirs: [], images: [] };
  const root = workspaceDir(dataDir, workspaceId);
  if (!isDirectory(path.dirname(root)) || !isDirectory(root)) return { text, dirs: [], images: [] };
  const expanded = text.replace(ATTACHMENT_REF, (ref, id, token) => {
    const name = token.replace(/\.+$/, "");
    if (name.includes("..") || !allowed(name) || name !== asciiFileName(name)) return ref;
    const dir = path.join(root, id);
    const file = path.join(dir, name);
    if (!isDirectory(dir) || !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return ref;
    dirs.add(dir);
    if (IMAGE.test(name)) images.add(file);
    return file + token.slice(name.length);
  });
  return { text: expanded, dirs: [...dirs], images: [...images] };
}

export function attachmentArgvCost(dirs: string[]): number {
  // Match fitAttachedFoldersForArgv's cost for --add-dir "<path>".
  return dirs.reduce((total, dir) => total + dir.length + 13, 0);
}

export function pruneAttachments(
  dataDir: string,
  now: number,
  references: Iterable<{ workspaceId: string; text: string }> = [],
  maxAgeMs = 30 * 86400000
): void {
  const root = path.resolve(dataDir, "attachments");
  if (!isDirectory(root)) return;
  const retained = new Set<string>();
  for (const { workspaceId, text } of references) {
    for (const match of text.matchAll(ATTACHMENT_REF)) retained.add(`${workspaceId}/${match[1]}`);
  }
  for (const workspace of fs.readdirSync(root, { withFileTypes: true })) {
    if (!workspace.isDirectory() || !WORKSPACE.test(workspace.name)) continue;
    const folder = path.join(root, workspace.name);
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory() || !ID.test(entry.name)) continue;
      if (retained.has(`${workspace.name}/${entry.name}`)) continue;
      const dir = path.join(folder, entry.name);
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (stat?.isDirectory() && now - stat.mtimeMs > maxAgeMs) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}
