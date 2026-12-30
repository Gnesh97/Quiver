import type { Task, Workspace } from "@acp/shared";
import { Check, Folder, FolderPlus, GitBranch } from "lucide-react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { keys } from "@/components/Hint";
import { BlurSwap } from "@/components/ui/BlurSwap";
import { Kbd } from "@/components/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useComposerPopover } from "@/lib/composer-popover";

export interface ComposerContextStripProps {
  workspaces: Workspace[];
  project: Workspace | undefined;
  tasks: Task[];
  onSelectWorkspace: (id: string) => void;
  onAddWorkspace: () => void;
  onSelectTask?: (task: Task) => void;
  onReloadSettings?: () => void;
  onOpenVsCode?: () => void;
  showSendHint?: boolean;
}

const press = "transition-[background-color,color,transform] active:scale-[0.97] active:[scale:none]! active:transform-[scale(0.97)] duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)]";
const trigger = `inline-flex h-6 min-w-0 items-center gap-1.5 rounded-md px-1.5 hover:bg-white/[0.08] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring ${press}`;
const item = `flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs enabled:hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:text-muted-foreground ${press}`;
const popover = "composer-pop w-72 max-w-(--radix-popover-content-available-width) p-1";

export function ComposerContextStrip({
  workspaces, project, tasks, onSelectWorkspace, onAddWorkspace, onSelectTask, onReloadSettings, onOpenVsCode, showSendHint = true
}: ComposerContextStripProps) {
  const projectName = project?.name ?? "Choose a project";
  const [projectOpen, setProjectOpen] = useComposerPopover("project");
  const [branchOpen, setBranchOpen] = useComposerPopover("branch", Boolean(project));
  const branches = project ? tasks.filter((task) =>
    task.workspaceId === project.id && task.branchName && task.status !== "done") : [];

  return (
    <div className="flex min-h-7 flex-wrap items-center justify-between gap-2 px-1 pt-0.5 text-xs text-muted-foreground">
      <div className="flex min-w-0 items-center gap-1">
        <Popover open={projectOpen} onOpenChange={setProjectOpen}>
          <PopoverTrigger asChild>
            <button type="button" aria-label={`Project: ${projectName}`} className={trigger}>
              <Folder className="size-3.5 shrink-0" aria-hidden="true" />
              <BlurSwap valueKey={project?.id ?? "none"} className="min-w-0">
                <span className="max-w-40 truncate">{projectName}</span>
              </BlurSwap>
            </button>
          </PopoverTrigger>
          <PopoverContent side="top" align="start" sideOffset={8} className={popover} aria-label="Projects">
            {workspaces.map((workspace) => (
              <PopoverPrimitive.Close key={workspace.id} asChild>
                <button type="button" className={item} title={workspace.rootPath}
                  aria-current={workspace.id === project?.id ? "true" : undefined} onClick={() => onSelectWorkspace(workspace.id)}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{workspace.name}</span>
                    <span className="block truncate text-[11px] text-subtle-foreground">{workspace.rootPath}</span>
                  </span>
                  {workspace.id === project?.id && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
                </button>
              </PopoverPrimitive.Close>
            ))}
            <div className="mt-1 border-t border-white/[0.10] pt-1">
              <PopoverPrimitive.Close asChild>
                <button type="button" className={item} onClick={onAddWorkspace}>
                  <FolderPlus className="size-3.5 shrink-0" aria-hidden="true" /> Add project
                </button>
              </PopoverPrimitive.Close>
            </div>
          </PopoverContent>
        </Popover>
        {project && (
          <>
            <span className="shrink-0 text-white/20" aria-hidden="true">/</span>
            <Popover open={branchOpen} onOpenChange={setBranchOpen}>
              <PopoverTrigger asChild>
                <button type="button" aria-label={`Branch: ${project.mainBranch}`} className={trigger}>
                  <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
                  <BlurSwap valueKey={project.mainBranch} className="min-w-0">
                    <span className="max-w-32 truncate">{project.mainBranch}</span>
                  </BlurSwap>
                </button>
              </PopoverTrigger>
              <PopoverContent side="top" align="start" sideOffset={8} className={popover} aria-label="Branches">
                <div className="flex items-center gap-2 px-2 py-1.5 text-xs">
                  <span className="min-w-0 truncate font-medium" title={project.mainBranch}>{project.mainBranch}</span>
                  <span className="shrink-0 text-[11px] text-subtle-foreground">Base branch</span>
                </div>
                {branches.map((task) => (
                  <PopoverPrimitive.Close key={task.id} asChild>
                    <button type="button" className={item} title={task.branchName ?? undefined} disabled={!onSelectTask} onClick={() => onSelectTask?.(task)}>
                      <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">{task.branchName}</span>
                    </button>
                  </PopoverPrimitive.Close>
                ))}
                {(onReloadSettings || onOpenVsCode) && (
                  <div className="mt-1 border-t border-white/[0.10] pt-1">
                    {onReloadSettings && (
                      <PopoverPrimitive.Close asChild>
                        <button type="button" className={item} onClick={onReloadSettings}>Reload project settings</button>
                      </PopoverPrimitive.Close>
                    )}
                    {onOpenVsCode && (
                      <PopoverPrimitive.Close asChild>
                        <button type="button" className={item} onClick={onOpenVsCode}>Open in editor</button>
                      </PopoverPrimitive.Close>
                    )}
                  </div>
                )}
              </PopoverContent>
            </Popover>
          </>
        )}
      </div>
      <div className="hidden items-center gap-3 text-[11px] text-subtle-foreground sm:flex">
        <span className="inline-flex items-center gap-1"><Kbd>{keys("K")}</Kbd> Commands</span>
        {showSendHint && <span className="inline-flex items-center gap-1"><Kbd>Enter</Kbd> Send</span>}
      </div>
    </div>
  );
}
