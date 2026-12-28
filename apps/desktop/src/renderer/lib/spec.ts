import type { Artifact, DagNode, SpecAssumption, SpecPayload, Task } from "@acp/shared";

export function unresolvedRedFlags(
  assumptions: Pick<SpecAssumption, "id" | "redFlag">[],
  inputs: Record<string, string>
): number {
  return assumptions.filter((a) => a.redFlag && !inputs[a.id]?.trim()).length;
}

export function resolvedInputs(inputs: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(inputs).map(([id, text]) => [id, text.trim()]).filter(([, text]) => text));
}

export function afterKeys({ dependsOn, serializedAfter }: Pick<DagNode, "dependsOn" | "serializedAfter">): string {
  if (dependsOn.length === 0) return "";
  return `after: ${dependsOn.map((key) => serializedAfter.includes(key) ? `${key} (serialized)` : key).join(", ")}`;
}

export function taskBadges(task: Task, tasks: Task[]): string[] {
  if (task.mergeQueuedAt) return ["merge sırasında"];
  if (task.status !== "queued") return [];
  const waiting = task.dependsOn.flatMap((id) => {
    const dep = tasks.find((entry) => entry.id === id);
    return dep?.status === "done" ? [] : [`bekliyor: ${dep?.prompt.split("\n")[0] ?? id}`];
  });
  return waiting.length === 0 && task.specArtifactId ? ["bekliyor: commit edilmemiş değişiklik veya boş slot yok"] : waiting;
}

/** The selection sticks: a newly arrived spec must not move the approve button under the user. */
export function pinnedSpecId(selectedId: string | null, specs: Pick<Artifact, "id">[]): string | null {
  return specs.some((spec) => spec.id === selectedId) ? selectedId : specs.at(-1)?.id ?? null;
}

// Artifacts have no updatedAt; a spec only ever moves forward through these stages.
function stage(spec: Artifact): number {
  const { status, taskIds } = spec.payload as SpecPayload;
  if (status === "running" || status === "awaiting_model") return 0;
  if (status !== "approved") return 1;
  return Object.keys(taskIds).length > 0 ? 3 : 2;
}

export function upsertSpec(specs: Artifact[], spec: Artifact): Artifact[] {
  const existing = specs.find((entry) => entry.id === spec.id);
  // By age: a live update can arrive before the list with the older specs.
  if (!existing) return [...specs, spec].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const currentRevision = (existing.payload as SpecPayload).selectionState?.revision ?? 0;
  const incomingRevision = (spec.payload as SpecPayload).selectionState?.revision ?? 0;
  return stage(existing) > stage(spec) || currentRevision > incomingRevision
    ? specs : specs.map((entry) => entry.id === spec.id ? spec : entry);
}
