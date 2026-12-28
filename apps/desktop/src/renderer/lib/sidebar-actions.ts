export function renameValue(draft: string, original: string): string | null {
  const value = draft.trim();
  return value && value !== original.trim() ? value : null;
}

export function renameAction(key: string, finished = false): "save" | "cancel" | "none" {
  if (finished) return "none";
  return key === "Enter" || key === "blur" ? "save" : key === "Escape" ? "cancel" : "none";
}

export function sidebarView(current: "chat" | "task" | "specs" | "skills", action: "selectTask" | "removed") {
  if (action === "selectTask") return "task";
  return current === "task" ? "chat" : current;
}

export function deletionPrompt(tasks: { status: string; worktreePath: string | null }[], chatStatus?: string) {
  const running = tasks.filter((task) => ["running", "verifying"].includes(task.status)).length;
  const unmerged = tasks.filter((task) => task.worktreePath || task.status === "ready_to_merge").length;
  const lead = chatStatus === "running";
  const message = chatStatus
    ? deleteConfirmation({ kind: "chat", taskCount: tasks.length, running, unmerged })
    : deleteConfirmation({ kind: "task", ...tasks[0]! });
  return {
    message: (lead ? "This will stop the running chat. " : "") + message,
    confirmation: { stopRunning: lead || running > 0, discardChanges: unmerged > 0 }
  };
}

type DeleteInfo =
  | { kind: "task"; status: string; worktreePath: string | null }
  | { kind: "chat"; taskCount: number; running: number; unmerged: number };

export function deleteConfirmation(info: DeleteInfo): string {
  if (info.kind === "task") {
    if (["running", "verifying"].includes(info.status)) {
      return info.worktreePath ? "Stop running task and delete it, including its unmerged changes?" : "Stop running task and delete?";
    }
    if (info.worktreePath || info.status === "ready_to_merge") return "Delete task and discard its changes?";
    return "Delete this task?";
  }
  if (!info.taskCount) return "Delete this chat?";
  const states = [info.running ? `${info.running} running` : "", info.unmerged ? `${info.unmerged} unmerged` : ""].filter(Boolean).join(", ");
  return `Delete this chat? Its ${info.taskCount} ${info.taskCount === 1 ? "task" : "tasks"}${states ? ` (${states})` : ""} will also be deleted.`;
}
