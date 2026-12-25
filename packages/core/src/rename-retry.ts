import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

/** Windows refuses a rename for a moment while Defender or the indexer reads a freshly written file. */
const LOCKED = new Set(["EPERM", "EBUSY", "EACCES"]);
const TRIES = 5;

export async function renameRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fs.promises.rename(from, to);
    } catch (err: unknown) {
      if (attempt >= TRIES || !LOCKED.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
      await sleep(attempt * 50);
    }
  }
}
