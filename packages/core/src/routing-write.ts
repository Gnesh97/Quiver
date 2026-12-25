import crypto from "node:crypto";
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { RoutingFileSchema, type RoutingSuggestion } from "@acp/shared";

/** Windows refuses a rename while another program has the file open. */
const LOCKED = new Set(["EPERM", "EBUSY", "EACCES"]);
let queue: Promise<unknown> = Promise.resolve();

const editedMeanwhile = () => conflict("routing.yaml was edited meanwhile. Look at the new suggestions.");

/**
 * Sets the current file aside as the backup and puts the new one in its place, so that a save landing until then
 * ends up in the backup rather than nowhere.
 */
async function swapIn(temp: string, target: string, source: string): Promise<void> {
  const backup = `${target}.bak`;
  await fs.promises.rename(target, backup);
  try {
    if (await fs.promises.readFile(backup, "utf8") !== source || fs.existsSync(target)) throw editedMeanwhile();
    await fs.promises.rename(temp, target);
  } catch (err) {
    // A file saved here meanwhile is newer than the one set aside, so it stays.
    if (!fs.existsSync(target)) await fs.promises.rename(backup, target);
    throw err;
  }
}

/** Changes one row of the matrix and nothing else; the file before the change stays in `<file>.bak`. */
export function applyRoutingSuggestion(filePath: string, s: RoutingSuggestion): Promise<void> {
  // One at a time, so that two changes do not undo each other.
  const applied = queue.then(() => apply(filePath, s));
  queue = applied.catch(() => {});
  return applied;
}

const conflict = (message: string) => Object.assign(new Error(message), { code: "CONFLICT" });

async function apply(filePath: string, s: RoutingSuggestion): Promise<void> {
  // A link keeps pointing at the user's own file.
  const target = await fs.promises.realpath(filePath);
  const source = await fs.promises.readFile(target, "utf8");
  const doc = parseDocument(source);
  if (doc.errors.length) throw new Error(`Invalid routing file ${filePath}: ${doc.errors[0]!.message}`);
  RoutingFileSchema.parse(doc.toJS());

  const matrix = doc.get("matrix");
  const index = isSeq(matrix) ? matrix.items.findIndex((item) => isMap(item) && item.get("maxScore") === s.maxScore) : -1;
  const row = isSeq(matrix) ? matrix.items[index] : undefined;
  const tier = isMap(row) ? row.get("tier", true) : undefined;
  const effort = isMap(row) ? row.get("effort", true) : undefined;
  if (!isScalar(tier) || !isScalar(effort) || tier.value !== s.from.tier || effort.value !== s.from.effort) {
    throw conflict("That routing rule changed meanwhile. Look at the new suggestions.");
  }

  // Splice the two values into the text as it is, the later one first so that the earlier offsets still hold.
  let next = source;
  for (const [node, value] of ([[tier, s.to.tier], [effort, s.to.effort]] as const).toSorted((a, b) => b[0].range![0] - a[0].range![0])) {
    const [start, end] = node.range!;
    const quote = /^["']/.exec(source.slice(start, end))?.[0] ?? "";
    next = next.slice(0, start) + quote + value + quote + next.slice(end);
  }
  // A copy without shared objects, so that a value reached through an anchor counts as a difference.
  const expected = JSON.parse(JSON.stringify(doc.toJS()));
  Object.assign(expected.matrix[index], s.to);
  const result = parseDocument(next);
  if (result.errors.length || !isDeepStrictEqual(result.toJS(), expected)) {
    throw conflict("That rule cannot be changed on its own (the file uses anchors). Edit routing.yaml by hand.");
  }
  RoutingFileSchema.parse(expected);

  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    const handle = await fs.promises.open(temp, "w");
    try {
      await handle.writeFile(next, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 1; ; attempt++) {
      // Checked first, so that the usual late edit leaves the old backup alone.
      if (await fs.promises.readFile(target, "utf8") !== source) throw editedMeanwhile();
      try {
        await swapIn(temp, target, source);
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
