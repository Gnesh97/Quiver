import type { Event } from "@acp/shared";

/** What the user has to know about a task and finds nowhere else in the app. */
export function taskNotices(events: Event[]): { id: number; text: string }[] {
  return events.flatMap(({ id, type, payload }) =>
    (type === "task.warning" || type === "merge.completed") && typeof payload.summary === "string" ? [{ id, text: payload.summary }] : []);
}

export function upsertEvent(events: Event[], event: Event): Event[] {
  return events.some((entry) => entry.id === event.id) ? events : [...events, event].sort((a, b) => a.id - b.id);
}
