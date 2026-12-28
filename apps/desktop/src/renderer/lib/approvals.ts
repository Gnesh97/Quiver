import type { InboxItem } from "@acp/shared";

export interface ApprovalView {
  title: string;
  approve: string;
  reject: string;
  /** What each button does to the task. */
  consequence: string;
}

const REJECT = "marks the task failed";

export function approvalView(item: InboxItem): ApprovalView {
  switch (item.kind) {
    case "quota_reached":
      throw new Error("A model must be chosen to continue.");
    case "permission":
      return { title: "The agent is asking for permission", approve: "Allow", reject: "Deny", consequence: `Deny ${REJECT}.` };
    case "doom_loop":
      return { title: "Stuck on the same error", approve: "Try again", reject: "Stop task", consequence: `Stop task ${REJECT}.` };
    case "verification_failed":
      return item.payload.noChanges === true
        ? { title: "Nothing was changed", approve: "Accept anyway", reject: "Stop task",
          consequence: `Accept anyway makes the task ready to merge. Stop task ${REJECT}.` }
        : { title: "Checks did not pass", approve: "Accept anyway", reject: "Reject changes",
          consequence: `Accept anyway makes the task ready to merge. Reject changes ${REJECT}.` };
    case "merge_conflict":
      return item.payload.retry === true
        ? { title: "The merge could not run", approve: "Back to merge queue", reject: "Reject changes",
          consequence: `Fix it in your checkout first. Reject changes ${REJECT}.` }
        : { title: "The changes conflict with your branch", approve: "Let the agent fix it", reject: "Reject changes",
          consequence: `Reject changes ${REJECT}.` };
  }
}

export function pendingApprovals(items: InboxItem[]): InboxItem[] {
  return items.filter((item) => item.status === "pending" && item.kind !== "quota_reached").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function pendingQuota(items: readonly InboxItem[], taskId: string): InboxItem | undefined {
  return items.find((item) => item.taskId === taskId && item.kind === "quota_reached" && item.status === "pending");
}

/** The request on screen stays there when the queue around it changes: its buttons must not end up under another one. */
export function shownIndex(queue: { id: string }[], shown: { id: string; index: number } | null): number {
  const found = queue.findIndex((item) => item.id === shown?.id);
  return found >= 0 ? found : Math.max(0, Math.min(shown?.index ?? 0, queue.length - 1));
}
