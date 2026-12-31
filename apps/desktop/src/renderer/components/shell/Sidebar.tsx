import { useRef, useState, type ReactNode } from "react";
import { FileText, GitPullRequest, Plus, Settings } from "lucide-react";
import type { ChatSession, Task, Workspace } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { taskStatusLabel } from "@/lib/copy";
import { taskBadges } from "@/lib/spec";
import { cn } from "@/lib/utils";
import { SIDEBAR_WIDTH, sidebarRows } from "@/lib/view";
import { deletionPrompt, renameAction, renameValue } from "@/lib/sidebar-actions";
import { StatusDot } from "./StatusDot";

export type View = "chat" | "task" | "specs";

interface SidebarProps {
  open: boolean;
  igorDock?: ReactNode;
  workspaces?: Workspace[];
  workspaceId: string;
  chats: ChatSession[];
  tasks: Task[];
  view: View;
  selectedChatId: string | null;
  selectedTaskId: string | null;
  canCreate: boolean;
  onNewChat: () => void;
  onNewTask: () => void;
  /** Puts the focus in the text box, once the menu that chose what to write is gone. */
  onWrite: () => void;
  onSelectChat: (id: string) => void;
  onSelectTask: (task: Task) => void;
  onArchiveTask?: (id: string, archived: boolean) => void;
  onRenameChat?: (id: string, title: string) => void;
  onDeleteChat?: (id: string, confirmation?: { stopRunning?: boolean; discardChanges?: boolean }) => void;
  onDeleteTask?: (id: string, confirmation?: { stopRunning?: boolean; discardChanges?: boolean }) => void;
  onOpenSpecs: () => void;
  onOpenSettings: () => void;
  accounts: ReactNode;
  /** A line under a task that needs a look before it is merged. */
  warningFor: (task: Task) => string | null;
  taskWaitingForModel: (id: string) => boolean;
}

const row = "q-press flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[13px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring";
const selected = "bg-accent ring-1 ring-inset ring-selection/40";
const handOffFocus = "data-closed:animate-none!";

export function Sidebar(props: SidebarProps) {
  const [writing, setWriting] = useState(false);
  const [editingChat, setEditingChat] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const renameFinished = useRef(false);
  const [renameChosen, setRenameChosen] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ kind: "chat" | "task"; id: string; message: string; confirmation: { stopRunning?: boolean; discardChanges?: boolean } } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const { chats, quickTasks, archived } = sidebarRows(props.chats, props.tasks, props.workspaceId);

  function askDeleteTask(task: Task) {
    setPendingDelete({ kind: "task", id: task.id, ...deletionPrompt([task]) });
  }

  function askDeleteChat(chat: ChatSession) {
    const tasks = props.tasks.filter((task) => task.chatSessionId === chat.id);
    setPendingDelete({ kind: "chat", id: chat.id, ...deletionPrompt(tasks, chat.status) });
  }

  function taskRow(task: Task) {
    const status = taskStatusLabel(task.status, props.taskWaitingForModel(task.id));
    const active = task.id === props.selectedTaskId && props.view === "task";
    const warning = props.warningFor(task);
    const canArchive = props.onArchiveTask && (task.status === "done" || task.status === "failed");
    const archive = () => props.onArchiveTask?.(task.id, !task.archivedAt);
    const archiveLabel = task.archivedAt ? "Restore" : "Archive";
    return (
      <ContextMenu key={task.id}>
        <ContextMenuTrigger asChild>
          <div className="group relative">
            <button type="button" title={task.prompt} aria-pressed={active} onClick={() => props.onSelectTask(task)}
              className={cn(row, "flex-wrap", canArchive && "pr-16", active && selected)}>
              <StatusDot tone={status.tone} label={status.label} />
              <span className="min-w-0 flex-1 truncate">{task.prompt}</span>
              {task.prUrl && (
                <span role="img" aria-label="Has pull request" title="Has pull request" className="inline-flex shrink-0 text-muted-foreground">
                  <GitPullRequest aria-hidden="true" className="size-3" />
                </span>
              )}
              {taskBadges(task, props.tasks).map((badge, index) => (
                <span key={index} className="ml-auto max-w-[50%] shrink-0 truncate text-xs text-subtle-foreground">{badge}</span>
              ))}
              {warning && <span className="w-full truncate pl-4 text-xs text-attention">{warning}</span>}
            </button>
            {canArchive && (
              <button type="button" onClick={archive}
                className="absolute right-1 top-1 rounded px-1.5 py-0.5 text-xs opacity-0 hover:bg-accent focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100">
                {archiveLabel}
              </button>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className={cn(pendingDelete?.id === task.id && handOffFocus)}>
          {canArchive && <ContextMenuItem onSelect={archive}>{archiveLabel}</ContextMenuItem>}
          <ContextMenuItem variant="destructive" onSelect={() => askDeleteTask(task)}>Delete</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
  }

  return (
    <>
      <nav aria-label="Projects and conversations" data-open={props.open} inert={!props.open}
        aria-hidden={!props.open || undefined} style={{ width: props.open ? SIDEBAR_WIDTH : 0 }}
        className="q-panel-slide relative z-1 min-h-0 shrink-0 [--panel-offset:-16px]">
        <div style={{ width: SIDEBAR_WIDTH }} className="absolute inset-y-0 left-0 flex min-h-0 flex-col gap-2 overflow-y-auto border-r border-white/[0.06] bg-sidebar p-2 q-scroll">
          <div className="flex items-center justify-between gap-1">
            <span className="truncate px-1 text-xs font-semibold tracking-wide text-muted-foreground">Workspace</span>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" disabled={!props.canCreate}><Plus aria-hidden="true" />New</Button>
              </DropdownMenuTrigger>
              {/* It closes at once, so that nothing that is typed next is lost. */}
              <DropdownMenuContent className={cn("w-44", writing && handOffFocus)} align="end"
                onCloseAutoFocus={(event) => {
                  if (!writing) return;
                  setWriting(false);
                  event.preventDefault();
                  props.onWrite();
                }}>
                <DropdownMenuItem onSelect={() => { setWriting(true); props.onNewChat(); }}>New chat</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => { setWriting(true); props.onNewTask(); }}>New quick task</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div className="flex min-h-24 flex-1 flex-col gap-0.5 overflow-y-auto q-scroll">
            <h2 className="px-2 pt-2 text-xs font-medium text-subtle-foreground">Chats</h2>
            {chats.length === 0 && <p className="px-2 text-xs text-muted-foreground">Start a chat from New.</p>}
            {chats.map(({ chat, tasks }) => {
              const active = props.view === "chat" && chat.id === props.selectedChatId;
              const startRename = () => {
                renameFinished.current = false;
                setEditingChat(chat.id);
                setEditTitle(chat.title);
              };
              const finishRename = (key: string) => {
                const action = renameAction(key, renameFinished.current);
                if (action === "none") return;
                renameFinished.current = true;
                setEditingChat(null);
                const title = renameValue(editTitle, chat.title);
                if (action === "save" && title) props.onRenameChat?.(chat.id, title);
              };
              return (
                <div key={chat.id}>
                  <ContextMenu>
                    <ContextMenuTrigger asChild>
                      {editingChat === chat.id ? <div className={cn(row, active && selected)} onDoubleClick={(event) => event.stopPropagation()}>
                        <input autoFocus maxLength={120} value={editTitle} aria-label="Chat title" className="min-w-0 flex-1 bg-transparent outline-none" onChange={(event) => setEditTitle(event.target.value)}
                          onBlur={() => finishRename("blur")} onClick={(event) => event.stopPropagation()}
                          onKeyDown={(event) => {
                            event.stopPropagation();
                            if (event.nativeEvent.isComposing) return;
                            if (event.key === "Enter" || event.key === "Escape") event.preventDefault();
                            finishRename(event.key);
                          }} />
                      </div> : <button type="button" title={chat.title} aria-pressed={active} onDoubleClick={(event) => { event.preventDefault(); event.stopPropagation(); startRename(); }} onClick={() => props.onSelectChat(chat.id)} className={cn(row, active && selected)}>
                        {chat.status === "running" && <StatusDot tone="working" label="Working" />}
                        {chat.status === "awaiting_model" && <StatusDot tone="attention" label="Waiting for a model" />}
                        {chat.status === "failed" && <StatusDot tone="failed" label="Failed" />}
                        <span className="truncate">{chat.title}</span>
                      </button>}
                    </ContextMenuTrigger>
                    {/* The input opens only after the menu is gone: a closing menu takes the focus back. */}
                    <ContextMenuContent className={cn((renameChosen === chat.id || pendingDelete?.id === chat.id) && handOffFocus)} onCloseAutoFocus={(event) => {
                      if (renameChosen !== chat.id) return;
                      setRenameChosen(null);
                      event.preventDefault();
                      startRename();
                    }}>
                      <ContextMenuItem onSelect={() => setRenameChosen(chat.id)}>Rename</ContextMenuItem>
                      <ContextMenuItem variant="destructive" onSelect={() => askDeleteChat(chat)}>Delete</ContextMenuItem>
                    </ContextMenuContent>
                  </ContextMenu>
                  {tasks.length > 0 && (
                    <div data-open={chat.id === props.selectedChatId} inert={chat.id !== props.selectedChatId}
                      className="q-disclosure-content ml-3 flex flex-col gap-0.5 border-l border-white/[0.08] pl-1.5">
                      {tasks.map(taskRow)}
                    </div>
                  )}
                </div>
              );
            })}
            <h2 className="px-2 pt-2 text-xs font-medium text-subtle-foreground">Quick tasks</h2>
            {quickTasks.length === 0 && <p className="px-2 text-xs text-muted-foreground">No quick tasks yet.</p>}
            {quickTasks.map(taskRow)}
            {archived.length > 0 && (
              <button type="button" aria-expanded={showArchived} onClick={() => setShowArchived(!showArchived)}
                className={cn(row, "text-xs text-muted-foreground")}>
                Archived ({archived.length})
              </button>
            )}
            {showArchived && archived.map(taskRow)}
          </div>

          <button type="button" aria-pressed={props.view === "specs"} onClick={props.onOpenSpecs} className={cn(row, props.view === "specs" && selected)}>
            <FileText aria-hidden="true" className="size-3.5" />Feature specs
          </button>
          {props.igorDock && <div className="shrink-0">{props.igorDock}</div>}
          <div className="border-t pt-2">{props.accounts}</div>
          <Button variant="ghost" className="justify-start" onClick={props.onOpenSettings}><Settings aria-hidden="true" />Settings</Button>
        </div>
      </nav>
      <Dialog open={Boolean(pendingDelete)} onOpenChange={(open) => { if (!open) setPendingDelete(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>Confirm deletion</DialogTitle><DialogDescription>{pendingDelete?.message}</DialogDescription></DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingDelete(null)}>Cancel</Button>
            <Button variant="destructive" onClick={() => { if (!pendingDelete) return; if (pendingDelete.kind === "chat") props.onDeleteChat?.(pendingDelete.id, pendingDelete.confirmation); else props.onDeleteTask?.(pendingDelete.id, pendingDelete.confirmation); setPendingDelete(null); }}>Delete</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
