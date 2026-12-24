import path from "node:path";
import type { DagPlan, SpecTask } from "@acp/shared";

/** "" means the repository root. A glob counts as the directory above its first wildcard, which covers all it can match. */
function normalizeFile(file: string): string {
  // Not "[": file names such as app/[id]/page.tsx are common.
  const literal = file.replace(/\\/g, "/").replace(/(^|\/)[^/]*[*?{].*$/, "$1") || ".";
  const norm = path.posix.normalize(literal).replace(/\/$/, "").toLowerCase();
  return norm === "." ? "" : norm;
}

function filesOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return true;
  const contains = (dir: string, file: string) => dir === "" || dir === file || file.startsWith(`${dir}/`);
  return a.map(normalizeFile).some((x) => b.map(normalizeFile).some((y) => contains(x, y) || contains(y, x)));
}

export function planDag(tasks: SpecTask[]): DagPlan {
  const nodes = tasks.map((task) => ({ ...task, dependsOn: [...task.dependsOn], serializedAfter: [] as string[] }));
  const byKey = new Map(nodes.map((node) => [node.key, node]));
  if (byKey.size !== nodes.length) throw new Error("Duplicate task key in plan");
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (dep === node.key) throw new Error(`Task depends on itself: ${node.key}`);
      if (!byKey.has(dep)) throw new Error(`Task ${node.key} has unknown dependency: ${dep}`);
    }
  }

  const done = new Set<string>();
  const stack = new Set<string>();
  const visit = (key: string): void => {
    if (done.has(key)) return;
    if (stack.has(key)) throw new Error(`Dependency cycle through task: ${key}`);
    stack.add(key);
    byKey.get(key)!.dependsOn.forEach(visit);
    stack.delete(key);
    done.add(key);
  };
  nodes.forEach((node) => visit(node.key));

  const dependsOnPath = (from: string, to: string, seen = new Set<string>()): boolean =>
    byKey.get(from)!.dependsOn.some((dep) => {
      if (dep === to) return true;
      if (seen.has(dep)) return false;
      seen.add(dep);
      return dependsOnPath(dep, to, seen);
    });

  // Edges are only added between unordered pairs, so no cycle can appear.
  nodes.forEach((earlier, i) => {
    for (const later of nodes.slice(i + 1)) {
      if (!filesOverlap(earlier.files, later.files)) continue;
      if (dependsOnPath(later.key, earlier.key) || dependsOnPath(earlier.key, later.key)) continue;
      later.dependsOn.push(earlier.key);
      later.serializedAfter.push(earlier.key);
    }
  });

  return { nodes };
}
