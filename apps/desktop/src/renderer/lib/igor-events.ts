import type { IgorSignals } from "./igor-state";

type Status = { id: string; status: string };

export interface IgorSnapshot {
  workspace: string;
  chat: string | null;
  empty: boolean;
  verificationFailure?: { workspace: string } | null;
  tasks: (Status & { mergeQueuedAt?: string | null })[];
  checks: Status[];
}

// A refreshed list may include old results. Only observed transitions are events.
export function igorEvents(previous: IgorSnapshot | null, current: IgorSnapshot): IgorSignals {
  const events: IgorSignals = {};
  const changed = !previous || previous.workspace !== current.workspace || previous.chat !== current.chat;
  if (current.empty && (changed || !previous.empty)) events.greeting = true;
  if (changed) return events;

  if (current.verificationFailure?.workspace === current.workspace &&
      current.verificationFailure !== previous.verificationFailure) events.failed = true;
  const priorTasks = new Map(previous.tasks.map(task => [task.id, task]));
  for (const task of current.tasks) {
    const before = priorTasks.get(task.id);
    if (!before || before.status === task.status) continue;
    if (task.status === "failed") events.failed = true;
    // Stopping a queued merge restores ready_to_merge without landing the change.
    const stoppedMerge = before.status === "verifying" && before.mergeQueuedAt;
    if (task.status === "done" || (task.status === "ready_to_merge" && !stoppedMerge)) events.completed = true;
  }
  if (current.checks.some(check => check.status === "failed" &&
    previous.checks.some(old => old.id === check.id && old.status !== "failed"))) events.failed = true;
  return events;
}
