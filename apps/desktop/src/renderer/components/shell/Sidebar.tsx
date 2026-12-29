import { useRef, useState, type ReactNode } from "react";
import { BookOpen, ChevronsUpDown, FileText, GitPullRequest, Plus, Settings } from "lucide-react";
import type { ChatSession, Task, Workspace } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { taskStatusLabel } from "@/lib/copy";
import { taskBadges } from "@/lib/spec";
import { cn } from "@/lib/utils";
import { SIDEBAR_WIDTH, sidebarRows } from "@/lib/view";
import { deletionPrompt, renameAction, renameValue } from "@/lib/sidebar-actions";
import { StatusDot } from "./StatusDot";

export type View = "chat" | "task" | "specs" | "skills";

interface SidebarProps {
  workspaces: Workspace[];
  workspaceId: string;
  chats: ChatSession[];
  tasks: Task[];
  view: View;
  selectedChatId: string | null;
  selectedTaskId: string | null;
  canCreate: boolean;
  onSelectWorkspace: (id: string) => void;
  onAddWorkspace: () => void;
  onNewChat: () => void;
  onNewTask: () => void;
  /** Puts the focus in the text box, once the menu that chose what to write is gone. */
  onWrite: () => void;
  onSelectChat: (id: string) => void;
  onSelectTask: (task: Task) => void;
  onRenameChat?: (id: string, title: string) => void;
  onDeleteChat?: (id: string, confirmation?: { stopRunning?: boolean; discardChanges?: boolean }) => void;
  onDeleteTask?: (id: string, confirmation?: { stopRunning?: boolean; discardChanges?: boolean }) => void;
  onOpenSpecs: () => void;
  onOpenSkills: () => void;
  onOpenSettings: () => void;
  /** Skills that wait to be approved. */
  skillsWaiting: number;
  accounts: ReactNode;
  /** A line under a task that needs a look before it is merged. */
  warningFor: (task: Task) => string | null;
  taskWaitingForModel: (id: string) => boolean;
}

const row = "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[13px] transition-[background-color,color,transform] duration-120 ease-out hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring active:scale-[0.98]";
const selected = "bg-accent ring-1 ring-inset ring-selection/40";

export function Sidebar(props: SidebarProps) {
  const workspace = props.workspaces.find((entry) => entry.id === props.workspaceId);
  const writing = useRef(false);
  const [editingChat, setEditingChat] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const renameFinished = useRef(false);
  const renameChosen = useRef(false);
  const [pendingDelete, setPendingDelete] = useState<{ kind: "chat" | "task"; id: string; message: string; confirmation: { stopRunning?: boolean; discardChanges?: boolean } } | null>(null);
  const { chats, quickTasks } = sidebarRows(props.chats, props.tasks, props.workspaceId);

  function askDeleteTask(task: Task) {
    setPendingDelete({ kind: "task", id: task.id, ...deletionPrompt([task]) });
  }

  function askDeleteChat(chat: ChatSession, tasks: Task[]) {
    setPendingDelete({ kind: "chat", id: chat.id, ...deletionPrompt(tasks, chat.status) });
  }

  function taskRow(task: Task) {
    const status = taskStatusLabel(task.status, props.taskWaitingForModel(task.id));
    const active = task.id === props.selectedTaskId && props.view === "task";
    const warning = props.warningFor(task);
    return (
      <ContextMenu key={task.id}>
        <ContextMenuTrigger asChild><button type="button" title={task.prompt} aria-pressed={active} onClick={() => props.onSelectTask(task)}
          className={cn(row, "flex-wrap", active && selected)}>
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
        </button></ContextMenuTrigger>
        <ContextMenuContent><ContextMenuItem variant="destructive" onSelect={() => askDeleteTask(task)}>Delete</ContextMenuItem></ContextMenuContent>
      </ContextMenu>
    );
  }

  return (
    <>
    <nav aria-label="Projects and conversations" style={{ width: SIDEBAR_WIDTH }} className="flex min-h-0 shrink-0 flex-col gap-2 overflow-y-auto border-r border-white/[0.06] bg-sidebar p-2">
      <div className="flex gap-1">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" className="min-w-0 flex-1 justify-between" title={workspace?.rootPath}>
              <span className="truncate">{workspace?.name ?? "Choose a project"}</span>
              <ChevronsUpDown aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-72">
            {props.workspaces.map((entry) => (
              <DropdownMenuItem key={entry.id} title={entry.rootPath} onSelect={() => props.onSelectWorkspace(entry.id)}>
                <span className="truncate">{entry.name}</span>
                <span className="ml-auto max-w-40 truncate text-xs text-subtle-foreground">{entry.rootPath}</span>
              </DropdownMenuItem>
            ))}
            {props.workspaces.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={props.onAddWorkspace}>Add project</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" disabled={!props.canCreate}><Plus aria-hidden="true" />New</Button>
          </DropdownMenuTrigger>
          {/* It closes at once, so that nothing that is typed next is lost. */}
          <DropdownMenuContent className="w-44 data-closed:animate-none!" align="end"
            onCloseAutoFocus={(event) => {
              if (!writing.current) return;
              writing.current = false;
              event.preventDefault();
              props.onWrite();
            }}>
            <DropdownMenuItem onSelect={() => { writing.current = true; props.onNewChat(); }}>New chat</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => { writing.current = true; props.onNewTask(); }}>New quick task</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="flex min-h-24 flex-1 flex-col gap-0.5 overflow-y-auto">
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
                <ContextMenuContent onCloseAutoFocus={(event) => {
                  if (!renameChosen.current) return;
                  renameChosen.current = false;
                  event.preventDefault();
                  startRename();
                }}>
                  <ContextMenuItem onSelect={() => { renameChosen.current = true; }}>Rename</ContextMenuItem>
                  <ContextMenuItem variant="destructive" onSelect={() => askDeleteChat(chat, tasks)}>Delete</ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
              {chat.id === props.selectedChatId && tasks.length > 0 && (
                <div className="ml-3 flex flex-col gap-0.5 border-l border-white/[0.08] pl-1.5">
                  {tasks.map(taskRow)}
                </div>
              )}
            </div>
          );
        })}
        <h2 className="px-2 pt-2 text-xs font-medium text-subtle-foreground">Quick tasks</h2>
        {quickTasks.length === 0 && <p className="px-2 text-xs text-muted-foreground">No quick tasks yet.</p>}
        {quickTasks.map(taskRow)}
      </div>

      <button type="button" aria-pressed={props.view === "specs"} onClick={props.onOpenSpecs} className={cn(row, props.view === "specs" && selected)}>
        <FileText aria-hidden="true" className="size-3.5" />Feature specs
      </button>
      <button type="button" aria-pressed={props.view === "skills"} onClick={props.onOpenSkills} className={cn(row, props.view === "skills" && selected)}>
        <BookOpen aria-hidden="true" className="size-3.5" />Skills
        {props.skillsWaiting > 0 && <span className="ml-auto text-xs text-attention">{props.skillsWaiting} to approve</span>}
      </button>
      <div className="border-t pt-2">{props.accounts}</div>
      <Button variant="ghost" className="justify-start" onClick={props.onOpenSettings}><Settings aria-hidden="true" />Settings</Button>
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
