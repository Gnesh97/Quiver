import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AccountLoginAdapterSchema, ProvidersFileSchema, type AccountLoginAdapter } from "@acp/shared";
import { parseDocument } from "yaml";
import { atomicRewriteFile } from "./atomic-write.js";

export function generateAccountId(adapter: AccountLoginAdapter, existingIds: Iterable<string>): string {
  const prefix = adapter === "claude-code" ? "claude" : "codex";
  const taken = new Set(existingIds);
  let id: string;
  do {
    id = `${prefix}-${crypto.randomBytes(3).toString("hex")}`;
  } while (taken.has(id));
  return id;
}

export interface AppendMembershipInput {
  id: string;
  adapter: AccountLoginAdapter;
  label: string;
  binary: string;
  profileDir: string;
}

export function appendMembership(filePath: string, input: AppendMembershipInput): Promise<void> {
  return atomicRewriteFile({
    filePath,
    editedMessage: "providers.yaml was edited meanwhile. Try again.",
    transform: (source) => appendEntry(source, input)
  });
}

function appendEntry(source: string, input: AppendMembershipInput): string {
  const doc = parseDocument(source);
  if (doc.errors.length) throw doc.errors[0]!;
  const original = doc.toJS();
  const existing = ProvidersFileSchema.parse(original);
  if (existing.memberships.some((m) => m.id === input.id)) {
    throw Object.assign(new Error(`Account ${input.id} already exists.`), { code: "CONFLICT" });
  }

  const adapter = AccountLoginAdapterSchema.parse(input.adapter);
  const first = existing.memberships.find((m) => m.adapter === adapter);
  const priority = Math.max(0, ...existing.memberships.map((m) => m.priority)) + 1;
  const entry = {
    id: input.id,
    adapter,
    label: input.label,
    binary: input.binary,
    priority,
    concurrencyLimit: first?.concurrencyLimit ?? 2,
    windowLimit: first?.windowLimit ?? 50,
    windowDurationSec: first?.windowDurationSec ?? 18000,
    enabled: true,
    ...(adapter === "claude-code" ? { claudeConfigDir: input.profileDir } : { codexHome: input.profileDir })
  };
  doc.addIn(["memberships"], doc.createNode(entry));

  const next = doc.toString();
  const reparsed = parseDocument(next);
  if (reparsed.errors.length) throw reparsed.errors[0]!;
  const updated = reparsed.toJS();
  ProvidersFileSchema.parse(updated);
  // Compare raw entries so schema defaults and stripped keys cannot hide changes to anchored values.
  if (!isDeepStrictEqual(updated.memberships, [...original.memberships, entry])) {
    throw Object.assign(new Error("Appending the account would change existing memberships."), { code: "CONFLICT" });
  }
  return next;
}
