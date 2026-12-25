import fs from "node:fs/promises";
import path from "node:path";
import type { QuotaWindow } from "@acp/shared";
import { asRecord, isoFromSeconds } from "./usage.js";

const TAIL_BYTES = 256 * 1024;

function codexWindows(rateLimits: unknown, observed: Date): QuotaWindow[] {
  const limits = asRecord(rateLimits);
  if (!limits) return [];
  return [limits.primary, limits.secondary].flatMap((value): QuotaWindow[] => {
    const limit = asRecord(value);
    if (!limit || typeof limit.used_percent !== "number" || typeof limit.window_minutes !== "number") return [];
    const usedRatio = Math.min(1, Math.max(0, limit.used_percent / 100));
    const resetsAt = typeof limit.resets_at === "number"
      ? isoFromSeconds(limit.resets_at)
      : typeof limit.resets_in_seconds === "number"
        ? isoFromSeconds(observed.getTime() / 1000 + limit.resets_in_seconds)
        : null;
    return [{
      window: limit.window_minutes <= 360 ? "five_hour" : "weekly",
      usedRatio,
      resetsAt,
      status: usedRatio >= 1 ? "exhausted" : "ok",
      observedAt: observed.toISOString()
    }];
  });
}

/** The newest rollout of the thread. Codex names the date folders in local time. */
async function findRollout(threadId: string, codexHome: string, now: Date): Promise<string | null> {
  let newest: { file: string; mtime: number } | null = null;
  // From tomorrow back to two days ago, so that a time zone difference or a long run does not hide the file.
  for (const offset of [1, 0, -1, -2]) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    const dir = path.join(codexHome, "sessions", String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      // "Contains": the name can hold two ids as "<id1>_<id2>".
      if (!name.startsWith("rollout-") || !name.endsWith(".jsonl") || !name.includes(threadId)) continue;
      const file = path.join(dir, name);
      const stat = await fs.stat(file).catch(() => null);
      if (stat?.isFile() && (!newest || stat.mtimeMs > newest.mtime)) newest = { file, mtime: stat.mtimeMs };
    }
  }
  return newest?.file ?? null;
}

async function readTail(file: string): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** The account limits codex last wrote for this thread. Only reads, and returns [] when there is nothing usable. */
export async function readCodexRollout(threadId: string, codexHome: string, now = new Date()): Promise<QuotaWindow[]> {
  // The id comes from CLI output and is matched against file names.
  if (!/^[0-9a-f-]{32,64}$/i.test(threadId)) return [];
  try {
    const file = await findRollout(threadId, codexHome, now);
    if (!file) return [];
    for (const line of (await readTail(file)).split("\n").reverse()) {
      if (!line.includes("\"token_count\"")) continue;
      try {
        const entry = asRecord(JSON.parse(line));
        const payload = asRecord(entry?.payload);
        if (payload?.type !== "token_count") continue;
        const stamp = new Date(String(entry?.timestamp));
        const windows = codexWindows(payload.rate_limits, Number.isNaN(stamp.getTime()) ? now : stamp);
        if (windows.length > 0) return windows;
      } catch {
        // A cut or half-written line.
      }
    }
  } catch {
    // Limits are optional: an unreadable file must not fail a run.
  }
  return [];
}
