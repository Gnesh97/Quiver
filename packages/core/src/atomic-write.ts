import crypto from "node:crypto";
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

/** Windows refuses a rename while another program has the file open. */
const LOCKED = new Set(["EPERM", "EBUSY", "EACCES"]);
let queue: Promise<unknown> = Promise.resolve();

/**
 * Sets the current file aside as the backup and puts the new one in its place, so that a save landing until then
 * ends up in the backup rather than nowhere.
 */
async function swapIn(temp: string, target: string, source: string, editedMeanwhile: () => Error): Promise<void> {
  const backup = `${target}.bak`;
  await fs.promises.rename(target, backup);
  try {
    if (await fs.promises.readFile(backup, "utf8") !== source || fs.existsSync(target)) throw editedMeanwhile();
    try {
      // link refuses to overwrite a destination that reappeared while checking backup.
      await fs.promises.link(temp, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw editedMeanwhile();
      throw err;
    }
  } catch (err) {
    // Restore with no-replace link so a concurrent save that landed at target is never overwritten.
    try {
      await fs.promises.link(backup, target);
      await fs.promises.rm(backup, { force: true }).catch(() => {});
    } catch (restoreErr) {
      if ((restoreErr as NodeJS.ErrnoException).code !== "EEXIST") {
        console.warn(`[acp] could not restore ${target} from ${backup}:`, restoreErr);
      }
    }
    throw err;
  }
}

export async function atomicRewriteFile({ filePath, transform, editedMessage }: {
  filePath: string;
  transform: (source: string) => string | Promise<string>;
  editedMessage: string;
}): Promise<void> {
  // Queue before resolving symlinks or the live file so overlapping rewrites never hit ENOENT mid-swap.
  const applied = queue.then(async () => {
    // A link keeps pointing at the user's own file.
    const target = await fs.promises.realpath(filePath);
    const { mode } = await fs.promises.stat(target);
    const fileMode = mode & 0o777;
    const source = await fs.promises.readFile(target, "utf8");
    const next = await transform(source);
    const editedMeanwhile = () => Object.assign(new Error(editedMessage), { code: "CONFLICT" });
    const temp = `${target}.${crypto.randomUUID()}.tmp`;
    let committed = false;
    try {
      const handle = await fs.promises.open(temp, "w", fileMode);
      try {
        await handle.writeFile(next, "utf8");
        if (process.platform !== "win32") await handle.chmod(fileMode);
        await handle.sync();
      } finally {
        await handle.close();
      }
      for (let attempt = 1; ; attempt++) {
        // Checked first, so that the usual late edit leaves the old backup alone.
        if (await fs.promises.readFile(target, "utf8") !== source) throw editedMeanwhile();
        try {
          await swapIn(temp, target, source, editedMeanwhile);
          committed = true;
          return;
        } catch (err) {
          if (attempt === 5 || !LOCKED.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
          await sleep(100);
        }
      }
    } finally {
      // Once swapIn succeeds the rewrite is committed; a failed temp cleanup must never reject it.
      await fs.promises.rm(temp, { force: true, maxRetries: 5, retryDelay: 50 }).catch((err: unknown) => {
        if (committed) console.warn(`[acp] could not remove temp file ${temp}:`, err);
      });
    }
  });

  // A failed write must not block subsequent writes.
  queue = applied.catch(() => {});
  await applied;
}
