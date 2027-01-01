import type { ProviderState, Task } from "@acp/shared";

export const STEERING_STATUS = { label: "Steering...", tone: "working" } as const;

export type WorkerDisplayState = "needs_approval" | "working" | "queued" | "failed" | "done";

export interface ActiveWorkerItem {
  task: Task;
  state: WorkerDisplayState;
  statusLabel?: string;
  providerLabel: string | null;
  providerShort: string;
}

export interface ActiveWorkersSummary {
  items: ActiveWorkerItem[];
  counts: {
    waiting: number;
    working: number;
    queued: number;
    failed: number;
    done: number;
  };
  headline: string;
}

export interface SelectActiveWorkersOptions {
  providers?: readonly ProviderState[];
  sessionStartedAtMs?: number;
  sessionTaskIds?: ReadonlySet<string>;
  waitingForModel?: (taskId: string) => boolean;
  steeringTaskId?: string | null;
  steeringTaskIds?: ReadonlySet<string>;
}

const priority: Record<WorkerDisplayState, number> = {
  needs_approval: 0,
  working: 1,
  queued: 2,
  failed: 3,
  done: 4,
};

function displayState(task: Task, opts: SelectActiveWorkersOptions): WorkerDisplayState | null {
  if (task.status === "needs_approval" || opts.waitingForModel?.(task.id)) return "needs_approval";
  if (task.status === "running" || task.status === "verifying") return "working";
  if (task.status === "queued") return "queued";

  const inSession = opts.sessionTaskIds?.has(task.id) ||
    (opts.sessionStartedAtMs !== undefined && Date.parse(task.updatedAt) >= opts.sessionStartedAtMs);
  if (!inSession) return null;
  if (task.status === "failed") return "failed";
  if (task.status === "done" || task.status === "ready_to_merge") return "done";
  return null;
}

function providerShort(name: string): string {
  if (/claude/i.test(name)) return "CL";
  if (/codex/i.test(name)) return "CX";
  if (/antigravity|agy/i.test(name)) return "AG";
  return name.slice(0, 2).toUpperCase() || "AI";
}

function workerItem(
  task: Task & { selectedMembershipId?: string | null; selectedProvider?: string | null },
  state: WorkerDisplayState,
  providers: readonly ProviderState[],
): ActiveWorkerItem {
  const selection = task.selectionState?.selection;
  const accountId = selection?.mode === "pinned"
    ? selection[task.selectionState?.activeSlot ?? "primary"]?.accountId
    : undefined;
  // What really ran wins over what was asked for.
  const id = task.accountId ?? task.selectedMembershipId ?? accountId;
  const name = task.provider ?? task.selectedProvider?.trim();
  const provider = providers.find((p) => p.membershipId === id)
    ?? providers.find((p) => p.membershipId === task.selectedProvider)
    ?? providers.find((p) => p.adapter.toLowerCase() === name?.toLowerCase());

  return {
    task,
    state,
    providerLabel: task.accountLabel ?? provider?.label ?? null,
    providerShort: providerShort(provider?.adapter.trim() || name || provider?.label.trim() || ""),
  };
}

export function selectActiveWorkers(
  tasks: readonly Task[],
  workspaceId: string | null | undefined,
  opts: SelectActiveWorkersOptions = {},
): ActiveWorkersSummary {
  if (!workspaceId) {
    return {
      items: [],
      counts: { waiting: 0, working: 0, queued: 0, failed: 0, done: 0 },
      headline: "",
    };
  }

  const items = tasks.flatMap((task) => {
    if (task.workspaceId !== workspaceId || task.archivedAt) return [];
    const state = displayState(task, opts);
    if (!state) return [];
    const item = workerItem(task, state, opts.providers ?? []);
    if (opts.steeringTaskId === task.id || opts.steeringTaskIds?.has(task.id)) item.statusLabel = STEERING_STATUS.label;
    return [item];
  }).sort((a, b) =>
    priority[a.state] - priority[b.state] || Date.parse(b.task.updatedAt) - Date.parse(a.task.updatedAt)
  );

  const count = (state: WorkerDisplayState) => items.filter((item) => item.state === state).length;
  const counts = {
    waiting: count("needs_approval"),
    working: count("working"),
    queued: count("queued"),
    failed: count("failed"),
    done: count("done"),
  };
  const headline = Object.entries(counts)
    .filter(([, total]) => total > 0)
    .map(([label, total]) => `${total} ${label}`)
    .join(" · ");
  return { items, counts, headline };
}

/** A task left to Auto says nothing about who runs it; its latest run does. */
export function withRunProviders(summary: ActiveWorkersSummary, adapters: Readonly<Record<string, string>>): ActiveWorkersSummary {
  return {
    ...summary,
    items: summary.items.map((item) => item.providerShort === "AI" && adapters[item.task.id]
      ? { ...item, providerShort: providerShort(adapters[item.task.id]!) }
      : item)
  };
}
