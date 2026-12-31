import type { Task, Workspace } from "@acp/shared";
import { Check, Folder, FolderPlus, GitBranch } from "lucide-react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { useEffect, useState } from "react";
import { daemonApi, type DaemonConnection } from "@/api";
import { keys } from "@/components/Hint";
import { BlurSwap } from "@/components/ui/BlurSwap";
import { Kbd } from "@/components/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useComposerPopover } from "@/lib/composer-popover";

export interface ComposerContextStripProps {
  conn: DaemonConnection | null;
  workspaces: Workspace[];
  project: Workspace | undefined;
  tasks: Task[];
  onSelectWorkspace: (id: string) => void;
  onAddWorkspace: () => void;
  onSelectBaseBranch: (workspaceId: string, mainBranch: string) => void;
  savingMainBranch: boolean;
  onError: (message: string) => void;
  onSelectTask?: (task: Task) => void;
  onReloadSettings?: () => void;
  onOpenVsCode?: () => void;
  showSendHint?: boolean;
}

const press = "q-press";
const trigger = `inline-flex h-6 min-w-0 items-center gap-1.5 rounded-md px-1.5 hover:bg-white/[0.08] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring ${press}`;
const item = `flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs enabled:hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:text-muted-foreground ${press}`;
const popover = "composer-pop w-72 max-w-(--radix-popover-content-available-width) p-1";

export function ComposerContextStrip({
  conn, workspaces, project, tasks, onSelectWorkspace, onAddWorkspace, onSelectBaseBranch, savingMainBranch, onError,
  onSelectTask, onReloadSettings, onOpenVsCode, showSendHint = true
}: ComposerContextStripProps) {
  const workspaceId = project?.id;
  const projectName = project?.name ?? "Choose a project";
  const [projectOpen, setProjectOpen] = useComposerPopover("project");
  const [branchOpen, setBranchOpen] = useComposerPopover("branch", Boolean(project));
  const [branchList, setBranchList] = useState<{ workspaceId: string; branches: string[] } | null>(null);
  const localBranches = branchList && branchList.workspaceId === workspaceId ? branchList.branches : [];
  const taskBranches = project ? tasks.filter((task) =>
    task.workspaceId === project.id && task.branchName && task.status !== "done") : [];

  useEffect(() => {
    setBranchList(null);
    if (!branchOpen || !conn || !workspaceId) return;
    let cancelled = false;
    daemonApi.listWorkspaceBranches(conn, workspaceId).then(
      ({ branches }) => { if (!cancelled) setBranchList({ workspaceId, branches }); },
      (error: unknown) => { if (!cancelled) onError(error instanceof Error ? error.message : String(error)); }
    );
    return () => { cancelled = true; };
  }, [branchOpen, conn, workspaceId, onError]);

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
              <PopoverContent side="top" align="start" sideOffset={8}
                className={`${popover} flex max-h-[min(18rem,var(--radix-popover-content-available-height))] flex-col`} aria-label="Branches">
                <div className="min-h-0 overflow-y-auto overscroll-contain">
                  <BaseBranchOptions mainBranch={project.mainBranch} branches={localBranches} saving={savingMainBranch}
                    onSelect={(branch) => onSelectBaseBranch(project.id, branch)} />
                  {taskBranches.map((task) => (
                    <PopoverPrimitive.Close key={task.id} asChild>
                      <button type="button" className={item} title={task.branchName ?? undefined} disabled={!onSelectTask} onClick={() => onSelectTask?.(task)}>
                        <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
                        <span className="truncate">{task.branchName}</span>
                      </button>
                    </PopoverPrimitive.Close>
                  ))}
                </div>
                {(onReloadSettings || onOpenVsCode) && (
                  <div className="mt-1 shrink-0 border-t border-white/[0.10] pt-1">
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

export function BaseBranchOptions({ mainBranch, branches, saving, onSelect }: {
  mainBranch: string;
  branches: string[];
  saving: boolean;
  onSelect: (branch: string) => void;
}) {
  return (
    <>
      <div className="flex items-center gap-2 px-2 py-1.5 text-xs" aria-current="true">
        <span className="min-w-0 truncate font-medium" title={mainBranch}>{mainBranch}</span>
        <span className="shrink-0 text-[11px] text-subtle-foreground">Base branch</span>
        <Check className="ml-auto size-3.5 shrink-0" aria-hidden="true" />
      </div>
      {branches.filter((branch) => branch !== mainBranch).map((branch) => (
        <button key={branch} type="button" className={item} title={branch} disabled={saving} onClick={() => onSelect(branch)}>
          <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{branch}</span>
        </button>
      ))}
    </>
  );
}
