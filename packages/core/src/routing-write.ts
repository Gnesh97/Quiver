import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { RoutingFileSchema, type RoutingSuggestion } from "@acp/shared";
import { atomicRewriteFile } from "./atomic-write.js";

/** Changes one row of the matrix and nothing else; the file before the change stays in `<file>.bak`. */
export function applyRoutingSuggestion(filePath: string, s: RoutingSuggestion): Promise<void> {
  // One at a time, so that two changes do not undo each other.
  return atomicRewriteFile({
    filePath,
    editedMessage: "routing.yaml was edited meanwhile. Look at the new suggestions.",
    transform: (source) => apply(filePath, s, source)
  });
}

const conflict = (message: string) => Object.assign(new Error(message), { code: "CONFLICT" });

function apply(filePath: string, s: RoutingSuggestion, source: string): string {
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
  return next;
}
