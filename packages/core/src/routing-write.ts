import crypto from "node:crypto";
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { RoutingFileSchema, type RoutingSuggestion } from "@acp/shared";

/** Windows refuses a rename while another program has the file open. */
const LOCKED = new Set(["EPERM", "EBUSY", "EACCES"]);
let queue: Promise<unknown> = Promise.resolve();

/** Changes one row of the matrix and nothing else; the file before the change stays in `<file>.bak`. */
export function applyRoutingSuggestion(filePath: string, s: RoutingSuggestion): Promise<void> {
  // One at a time, so that two changes do not undo each other.
  const applied = queue.then(() => apply(filePath, s));
  queue = applied.catch(() => {});
  return applied;
}

async function apply(filePath: string, s: RoutingSuggestion): Promise<void> {
  // A link keeps pointing at the user's own file.
  const target = await fs.promises.realpath(filePath);
  const source = await fs.promises.readFile(target, "utf8");
  const doc = parseDocument(source);
  if (doc.errors.length) throw new Error(`Invalid routing file ${filePath}: ${doc.errors[0]!.message}`);
  RoutingFileSchema.parse(doc.toJS());

  const matrix = doc.get("matrix");
  const row = isSeq(matrix) ? matrix.items.find((item) => isMap(item) && item.get("maxScore") === s.maxScore) : undefined;
  const tier = isMap(row) ? row.get("tier", true) : undefined;
  const effort = isMap(row) ? row.get("effort", true) : undefined;
  if (!isScalar(tier) || !isScalar(effort) || tier.value !== s.from.tier || effort.value !== s.from.effort) {
    throw Object.assign(new Error("That routing rule changed meanwhile. Look at the new suggestions."), { code: "CONFLICT" });
  }
  tier.value = s.to.tier;
  effort.value = s.to.effort;
  RoutingFileSchema.parse(doc.toJS());

  let next = doc.toString({ lineWidth: 0 });
  if (source.includes("\r\n")) next = next.replace(/\r?\n/g, "\r\n");
  await fs.promises.copyFile(target, `${target}.bak`);
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temp, next, "utf8");
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.promises.rename(temp, target);
        return;
      } catch (err) {
        if (attempt === 5 || !LOCKED.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
        await sleep(100);
      }
    }
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
}
