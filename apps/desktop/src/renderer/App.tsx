import { sidebarView } from "@/lib/sidebar-actions";
import { attachedFoldersBadgeText, attachedFoldersTooltip } from "@/lib/attached-folders";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Folder, PanelRight } from "lucide-react";
import { MotionConfig } from "motion/react";
import { toast } from "sonner";
import { SpecPayloadSchema, skillBudget, TASK_PROFILES } from "@acp/shared";
import type { Artifact, AttachedFolder, ChatMessage, CreateMemoryInput, ModelSelection, NotificationTarget, PermissionMode, SelectionState, SetupInput, SetupProposal, SkillRef, Task, TaskProfileId } from "@acp/shared";
import { daemonApi } from "./api";
import { CommandPalette } from "./components/CommandPalette";
import { DiffViewer } from "./components/DiffViewer";
import { ChecksTab } from "./components/inspector/ChecksTab";
import { ComposerContextStrip } from "./components/composer/ComposerContextStrip";
import { ComposerModelMenu } from "./components/composer/ComposerModelMenu";
import { ModelPicker } from "./components/composer/ModelPicker";
import { ChatWork, emptyChatWorkDraft, type ChatWorkDraft } from "./components/composer/ChatWork";
import { useModelDrafts } from "./state/useModelDrafts";
import { activeWarning } from "./lib/active-quota";
import { pendingApprovals, pendingQuota } from "./lib/approvals";
import { QuotaNotice } from "./components/QuotaNotice";
import { ApprovalBar } from "./components/composer/ApprovalBar";
import { PlanDrawer } from "./components/composer/PlanDrawer";
import { QueuedMessage } from "./components/composer/QueuedMessage";
import { Composer, ComposerSelect } from "./components/composer/Composer";
import { IssueDialog } from "./components/composer/IssueDialog";
import { PullRequestDialog } from "./components/composer/PullRequestDialog";
import { ActivityView } from "./components/feed/ActivityView";
import { ChatView } from "./components/feed/ChatView";
import { UsagePopover } from "./components/feed/UsagePopover";
import { CheckCard } from "./components/feed/CheckCard";
import { IgorAvatar } from "./components/igor/IgorAvatar";
import { IgorStatusCard } from "./components/igor/IgorStatusCard";
import { useIgor } from "./components/igor/useIgor";
import { EmptyState } from "./components/feed/EmptyState";
import { DiscardTaskButton } from "./components/feed/TaskCard";
import { MemoryPanel } from "./components/MemoryPanel";
import { ProjectSetupCard } from "./components/ProjectSetupCard";
import { SetupWizard } from "./components/SetupWizard";
import { SpecPanel } from "./components/SpecPanel";
import { UpdateBanner } from "./components/UpdateBanner";
import { WorktreeTerminal } from "./components/WorktreeTerminal";
import { HistoryTab } from "./components/inspector/HistoryTab";
import { Inspector } from "./components/inspector/Inspector";
import { InstallCard } from "./components/skills/InstallCard";
import { SkillsView } from "./components/skills/SkillsView";
import { AddAccountDialog } from "./components/settings/AddAccountDialog";
import { AttachedFoldersSection } from "./components/settings/AttachedFoldersSection";
import { AppearanceSection } from "./components/settings/AppearanceSection";
import { SettingsDialog } from "./components/settings/SettingsDialog";
import { UsagePanel } from "./components/settings/UsagePanel";
import { VaultSettingsSection } from "./components/settings/VaultSettingsSection";
import { WorkspaceVaultSection } from "./components/settings/WorkspaceVaultSection";
import { VaultSyncCard } from "./components/vault/VaultSyncCard";
import { AccountsStrip } from "./components/shell/AccountsStrip";
import { Sidebar } from "./components/shell/Sidebar";
import { TitleBar } from "./components/shell/TitleBar";
import { StatusDot } from "./components/shell/StatusDot";
import { Button } from "./components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip";
import { Toaster } from "./components/ui/sonner";
import { activityRows } from "./lib/activity";
import { selectActiveWorkers, STEERING_STATUS } from "./lib/active-workers";
import { collectAttachmentRefs } from "./lib/attachments";
import { composerMode, draftKey, moveChoice, moveDraft, queuedNoteProblem, restoreFailed, withRemoved } from "./lib/composer";
import { openComposerPopoverNextFrame, setPopoverOpen } from "./lib/composer-popover";
import { canFocusComposer, promptHistory, redirectsToComposer } from "./lib/composer-keys";
import { quoteWithin } from "./lib/quote";
import { applyReduceMotionAttribute, useAppearancePrefs } from "./lib/appearance";
import { failureText, conflictWarning, permissionModeLabel, skillsProblem, taskPresetCopy, taskStatusLabel } from "./lib/copy";
import { igorStatusLabel } from "./lib/igor-state";
import { modelName } from "./lib/model-picker";
import { loadPresets, presetNameTaken, presetSkills, savePresets, upsertPreset, type Preset } from "./lib/presets";
import { dismissSetupId, draftFromSetup, loadDismissedSetupIds, shouldOfferSetup, type SetupDraft } from "./lib/setup-helpers";
import { shortcutFor } from "./lib/shortcuts";
import { addSkill, chosenSkills, matchSkills, moveSkills, removeSkill, removeSkills } from "./lib/skill-input";
import { openInstalls } from "./lib/skill-install";
import type { SeenSkills } from "./lib/skills";
import { pinnedSpecId } from "./lib/spec";
import { pickDisplayedVaultSync, previousUndoableVaultSync } from "./lib/vault";
import { cn } from "./lib/utils";
import { isInspectorVisible, toastFor } from "./lib/view";
import { useChatStore } from "./state/useChats";
import { useDaemon } from "./state/useDaemon";
import { detailState } from "./lib/detail-state";
import { useUi } from "./state/useUi";

const noMessages: ChatMessage[] = [];
/** The one reading column that messages, composer and context strip share. */
const column = "mx-auto flex min-h-0 w-full max-w-[760px] flex-col gap-3 px-4";
type SettingsTab = "accounts" | "project" | "notes" | "skills" | "usage" | "service" | "appearance";

function PresetOptions({ presets, onSave, onApply, onDelete }: {
  presets: Preset[];
  onSave: (name: string) => void;
  onApply: (preset: Preset) => void;
  onDelete: (id: string) => void;
}) {
  const [name, setName] = useState<string | null>(null);
  const taken = name !== null && presetNameTaken(presets, name);
  return (
    <div className="grid w-full min-w-0 grid-cols-1 gap-1">
      {name === null ? (
        <Button type="button" size="sm" variant="ghost" className="justify-self-start" onClick={() => setName("")}>
          {taskPresetCopy.save}
        </Button>
      ) : (
        <form className="flex items-center gap-1" onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!name.trim()) return;
          onSave(name.trim());
          setName(null);
        }}>
          <input autoFocus aria-label={taskPresetCopy.name} placeholder={taskPresetCopy.name} value={name}
            onChange={(event) => setName(event.target.value)}
            className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2 text-sm focus-visible:outline-2 focus-visible:outline-ring" />
          <Button type="submit" size="sm" disabled={!name.trim()}>{taken ? "Replace" : "Save"}</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setName(null)}>Cancel</Button>
        </form>
      )}
      {taken && <p role="status" className="px-1 text-xs text-attention">{taskPresetCopy.taken}</p>}
      {presets.length > 0 && (
        <ul aria-label="Task presets" className="q-scroll max-h-36 overflow-y-auto">
          {presets.map(preset => (
            <li key={preset.id} className="flex items-center gap-1">
              <Button type="button" size="sm" variant="ghost" aria-label={taskPresetCopy.apply(preset.name)} title={preset.name}
                className="min-w-0 flex-1 justify-start" onClick={() => onApply(preset)}>
                <span className="truncate">{preset.name}</span>
              </Button>
              <Button type="button" size="sm" variant="ghost" aria-label={taskPresetCopy.remove(preset.name)} onClick={() => onDelete(preset.id)}>
                Delete
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Drawer({ children, className }: { children: ReactNode; className: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const last = useRef<ReactNode>(null);
  const [mounted, setMounted] = useState(false);
  const open = Boolean(children);
  useLayoutEffect(() => {
    if (open) last.current = children;
  }, [open, children]);
  useLayoutEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!ref.current) return;
    // Follow the CSS exit, including cancellation when motion preferences change.
    const animations = ref.current.getAnimations();
    let cancelled = false;
    const finish = () => {
      if (cancelled) return;
      last.current = null;
      setMounted(false);
    };
    if (!animations.length) finish();
    else void Promise.allSettled(animations.map((animation) => animation.finished)).then(finish);
    return () => { cancelled = true; };
  }, [open]);
  if (!open && !mounted) return null;
  return (
    <div ref={ref} data-open={open} inert={!open} className={cn("q-drawer", className)}>
      {open ? children : last.current}
    </div>
  );
}

export function App() {
  const ui = useUi();
  const {
    view, setView, sidebarOpen, setSidebarOpen, inspectorOpen, dispatchInspector, terminalOpen, setTerminalOpen,
    paletteOpen, setPaletteOpen, wizardOpen, setWizardOpen, settingsOpen, setSettingsOpen
  } = ui;
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("accounts");
  const [appearance, updateAppearance] = useAppearancePrefs();
  useEffect(() => applyReduceMotionAttribute(appearance.reduceMotionOverride), [appearance.reduceMotionOverride]);

  const chatStore = useChatStore();
  const { chats, selectedChatId, setSelectedChatId, messagesByChat, streamingByChat, drafts, setDrafts, skillChips, setSkillChips } = chatStore;
  const onTaskChange = useCallback(() => {
    setTerminalOpen(false);
  }, []);
  const onNoWorkspace = useCallback(() => {
    setPaletteOpen(false);
    setWizardOpen(true);
  }, []);
  const {
    quotaNotices, handleDismissQuotaNotice, handleQuotaSwitch, handleQuotaContinue,
    savingSetup, handleSaveProjectSetup, setupErrorWorkspaceId,
    savingMainBranch, handleUpdateMainBranch,
    savingAttachedFolders, attachedFoldersError, clearAttachedFoldersError, handleUpdateAttachedFolders,
    vaultConfig, savingVaultConfig, vaultConfigError, clearVaultConfigError, handleUpdateVaultConfig,
    savingWorkspaceVault, workspaceVaultError, clearWorkspaceVaultError, handleUpdateWorkspaceVault,
    vaultSyncsByWs, vaultSyncBusy, vaultSyncError, clearVaultSyncError,
    handleStartVaultSync, handleApplyVaultSync, handleDiscardVaultSync, handleUndoVaultSync,
    conn, skills, workspaces, tasks, providers, inboxItems, resolvingInboxId, verifyingTaskId, verificationFailure, selectedWs, selectedTaskId, profile, prompt, setPrompt, logsByRun, preview, previewing, syncingConfig, starting, steeringTaskId, steeringTaskIds, submittingComment, instruction, setInstruction, error, setError, memory, memoryFilter, setMemoryFilter, problems, handleSaveProblem, handleIgnoreProblem, specs, resolutionsBySpec, setResolutionsBySpec, enqueuingTaskId, workspaceChats, activeChat, activeTask, activeDetail, detailRuns, runIds, canOpenWorktree, canVerify, canStart, input, taskSelection, setTaskSelection, modelCatalog, selectTask, invalidatePreview, selectWorkspace, selectProfile, handleNewChat, handleStartChat, handleChatTurn, handleQueuedChat, handleUpdateChat, handleDeleteChat, handleArchiveTask, handleDeleteTask, handleStopChat, handleMemoryWrite, handleAddWorkspace, handleSyncConfig, checkingHealth, detailFailed, reloadDetail, handleCheckHealth, handleResetCooldown, handlePreview, handleStartTask, handleWizardPreview, handleStopTask, handleDiscardTask, handleSteerTask, handleCreateComment, handleResolveComment, handleResolveInbox, handleVerifyTask, handleCreateSpec, handleApproveSpec, handleEnqueueMerge, publishingTaskId, handlePublish, fetchingComments, handleGetReviewComments,
    handleGetFailedChecks, handleFixChecks, handleFixComment, handleOpenVsCode, notices, latestRun, skillsRevision, refreshSkills, skillInstalls, rebaseStatus, updatingTaskId, handleRewind, handleUpdateFromMain
    , activeChecks, runningCheckId, handleRunCheck, handleDismissCheck, handleBranchChat
  } = useDaemon(chatStore, { onTaskChange, onNoWorkspace, onRemoved: () => {
    setView(sidebarView(view, "removed"));
    dispatchInspector("newChat");
  } });

  const modelDraft = useModelDrafts(selectedWs, modelCatalog);
  const leadState = activeChat?.leadState;
  const lead = modelDraft("lead", activeChat?.id, leadState?.nextSelection ?? leadState?.selection);
  const worker = modelDraft("worker", activeChat?.id, activeChat?.workerSelection);
  const savedTask = activeTask?.selectionState;
  const current = savedTask?.nextSelection ?? savedTask?.selection;
  const note = modelDraft("note", selectedTaskId, current);
  const rewind = modelDraft("rewind", selectedTaskId, savedTask?.selection);
  const specChoice = modelDraft("spec");
  const quick = modelDraft("task", null, taskSelection);
  const issueChoice = modelDraft("issue", null, taskSelection);
  const [requests, setRequests] = useState<Record<string, string>>({});
  const [selectedSpecs, setSelectedSpecs] = useState<Record<string, string>>({});
  const workspaceSpecs = specs.filter((spec) => spec.workspaceId === selectedWs);
  const selectedSpecId = pinnedSpecId(selectedSpecs[selectedWs] ?? null, workspaceSpecs);
  const selectedSpec = workspaceSpecs.find((spec) => spec.id === selectedSpecId);
  const parsedSpec = selectedSpec && SpecPayloadSchema.safeParse(selectedSpec.payload);
  const specData = parsedSpec?.success ? parsedSpec.data : undefined;
  useEffect(() => {
    if (selectedSpecId) {
      setSelectedSpecs((prev) => prev[selectedWs] ? prev : { ...prev, [selectedWs]: selectedSpecId });
    }
  }, [selectedSpecId, selectedWs]);

  function selectSpec(id: string, workspaceId = selectedWs) {
    setSelectedSpecs((prev) => ({ ...prev, [workspaceId]: id }));
  }

  function showCreatedSpec(spec: Artifact) {
    selectSpec(spec.id, spec.workspaceId);
    setView("specs");
  }

  const accountLabels = Object.fromEntries(providers.map(p => [p.membershipId, p.label]));
  const picker = { catalog: modelCatalog, accountLabels };
  function draftPicker(label: string, draft: typeof note) {
    return <ModelPicker key={draft.key} label={label} {...picker} value={draft.value} onChange={draft.onChange} />;
  }

  const taskPause = activeTask && pendingQuota(inboxItems, activeTask.id);
  const activeTaskStatus = activeTask && (steeringTaskId === activeTask.id
    ? STEERING_STATUS
    : taskStatusLabel(activeTask.status, Boolean(taskPause)));
  const chatPaused = activeChat?.status === "awaiting_model";
  const specPaused = specData?.status === "awaiting_model";
  const blocked = view === "task" ? Boolean(taskPause) : view === "chat" ? chatPaused : view === "specs" && specPaused;
  const taskWaitingForModel = (id: string) => Boolean(pendingQuota(inboxItems, id));
  function quotaCard(kind: "chat" | "task" | "spec", id: string, state?: SelectionState, pauseId?: string) {
    const target = { kind, id };
    if (pauseId) return <QuotaNotice key={pauseId} notice={{ kind: "pause", id: pauseId }} {...picker}
      onContinue={selection => handleQuotaContinue(target, selection)} />;
    const notice = activeWarning(state, quotaNotices);
    if (!notice) return null;
    return <QuotaNotice key={id + notice.id} notice={{ kind: "warning", id: notice.id }}
      value={state?.nextSelection ?? state?.selection} {...picker}
      onSwitch={selection => handleQuotaSwitch(target, selection)}
      onDismiss={() => handleDismissQuotaNotice(notice.id)} />;
  }

  const [issueOpen, setIssueOpen] = useState(false);
  const [pullRequestWorkspace, setPullRequestWorkspace] = useState<string | null>(null);
  const pullRequestOpen = pullRequestWorkspace === selectedWs;
  const [presets, setPresets] = useState(loadPresets);
  const [permissionModes, setPermissionModes] = useState<Record<string, PermissionMode>>({});
  const [chatPermissionModes, setChatPermissionModes] = useState<Record<string, PermissionMode>>({});
  const [chatWorkDrafts, setChatWorkDrafts] = useState<Record<string, ChatWorkDraft>>({});
  const [savingModels, setSavingModels] = useState<Record<string, { leadSelection?: ModelSelection; workerSelection?: ModelSelection }>>({});
  const saving = activeChat ? savingModels[activeChat.id] : undefined;
  const workerValue = saving?.workerSelection ?? worker.value;
  const outdatedDaemon = Boolean(conn?.outdated);
  const permissionMode: PermissionMode = outdatedDaemon ? "auto_edit" : (permissionModes[selectedWs] ?? "auto_edit");
  const setPermissionMode = (next: PermissionMode) => {
    if (!selectedWs) return;
    setPermissionModes((prev) => ({ ...prev, [selectedWs]: next }));
  };
  // Keyed by chat; the project's id holds the pick for a chat not yet made.
  const permissionKey = activeChat?.id ?? selectedWs;
  const chatPermissionMode: PermissionMode = outdatedDaemon
    ? "auto_edit"
    : (activeChat
      ? (chatWorkDrafts[activeChat.id]?.permissionMode ?? chatPermissionModes[permissionKey] ?? "auto_edit")
      : (chatPermissionModes[permissionKey] ?? "auto_edit"));
  const setChatPermissionMode = (next: PermissionMode) => {
    if (!selectedWs) return;
    setChatPermissionModes((prev) => ({ ...prev, [permissionKey]: next }));
    if (activeChat) {
      setChatWorkDrafts((prev) => ({
        ...prev,
        [activeChat.id]: {
          ...(prev[activeChat.id] ?? emptyChatWorkDraft(next)),
          permissionMode: next
        }
      }));
    }
  };
  const clearPermissionMode = (workspaceId: string) => {
    setPermissionModes((prev) => {
      if (!(workspaceId in prev)) return prev;
      const next = { ...prev };
      delete next[workspaceId];
      return next;
    });
  };
  const quickTaskInput = outdatedDaemon ? input : { ...input, permissionMode };
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [setupState, setSetupState] = useState<{ workspaceId: string; proposal: SetupProposal } | null>(null);
  const [setupDrafts, setSetupDrafts] = useState<Record<string, SetupDraft>>({});
  const [setupLoadErrorWs, setSetupLoadErrorWs] = useState<string | null>(null);
  const [setupRevision, setSetupRevision] = useState(0);
  const [dismissedSetupIds, setDismissedSetupIds] = useState<Set<string>>(() => loadDismissedSetupIds());
  const project = workspaces.find((entry) => entry.id === selectedWs);
  const originalChat = workspaceChats.find((chat) => chat.id === activeChat?.branchedFromChatId);
  const activeTaskWorkspace = workspaces.find((entry) => entry.id === activeTask?.workspaceId);

  function openSettings() {
    setSettingsTab("accounts");
    setSettingsOpen(true);
  }

  function openProjectSettings() {
    clearAttachedFoldersError();
    setSettingsTab("project");
    setSettingsOpen(true);
  }

  function folderBadge(folders: AttachedFolder[]) {
    const badgeText = attachedFoldersBadgeText(folders);
    if (!badgeText) return null;
    return (
      <button type="button" onClick={openProjectSettings} title={attachedFoldersTooltip(folders)}
        className="q-press inline-flex max-w-full shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        <Folder className="size-3 shrink-0" aria-hidden="true" /><span className="truncate">{badgeText}</span>
      </button>
    );
  }

  const mode = composerMode({ view: view === "task" ? "task" : "chat", chatStatus: activeChat?.status, taskStatus: activeTask?.status });
  const setupProposal = setupState?.workspaceId === selectedWs ? setupState.proposal : null;
  const activeSetupDraft = project && setupProposal
    ? (setupDrafts[project.id] ?? draftFromSetup(setupProposal.setup))
    : undefined;
  const setupLoadFailed = setupLoadErrorWs === selectedWs;
  const showSetupBanner = view === "task" && Boolean(project && setupProposal) &&
    (!activeTask || activeTask.status === "ready_to_merge") &&
    shouldOfferSetup({ proposal: setupProposal, workspaceId: selectedWs, dismissedIds: dismissedSetupIds });
  const setupError = setupErrorWorkspaceId === selectedWs ? error : null;

  function updateSetupDraft(workspaceId: string, next: SetupDraft) {
    setSetupDrafts((prev) => ({ ...prev, [workspaceId]: next }));
  }

  function clearSetupDraft(workspaceId: string) {
    setSetupDrafts((prev) => {
      if (!(workspaceId in prev)) return prev;
      const next = { ...prev };
      delete next[workspaceId];
      return next;
    });
  }

  useEffect(() => {
    setSetupState((prev) => conn && prev?.workspaceId === selectedWs ? prev : null);
    setSetupLoadErrorWs((prev) => conn && prev === selectedWs ? prev : null);
    if (!conn || !selectedWs) return;
    let cancelled = false;
    daemonApi.getWorkspaceSetup(conn, selectedWs)
      .then((proposal) => {
        if (cancelled) return;
        setSetupState({ workspaceId: selectedWs, proposal });
        setSetupLoadErrorWs((prev) => prev === selectedWs ? null : prev);
        if (proposal.exists) clearSetupDraft(selectedWs);
      })
      .catch(() => {
        if (!cancelled) setSetupLoadErrorWs(selectedWs);
      });
    return () => { cancelled = true; };
  }, [conn, selectedWs, project, setupRevision]);

  async function saveSetup(input: SetupInput): Promise<boolean> {
    setError(null);
    if (!await handleSaveProjectSetup(selectedWs, input)) {
      // Refresh on failure so an externally created .acp.yaml (409) stops offering creation.
      setSetupRevision((revision) => revision + 1);
      return false;
    }
    clearSetupDraft(selectedWs);
    setSetupState((prev) => prev?.workspaceId === selectedWs
      ? { workspaceId: selectedWs, proposal: { ...prev.proposal, exists: true } }
      : prev);
    setSetupLoadErrorWs((prev) => prev === selectedWs ? null : prev);
    return true;
  }

  const [seenSkills, setSeenSkills] = useState<SeenSkills>({});
  // The project that can use GitHub: it has a GitHub remote and gh is signed in.
  const [githubWs, setGithubWs] = useState<string | null>(null);
  useEffect(() => {
    if (!conn || !selectedWs) return;
    let cancelled = false;
    daemonApi.getGithubState(conn, selectedWs)
      .then(({ state }) => { if (!cancelled) setGithubWs(state === "ready" ? selectedWs : null); })
      // Without GitHub the button is just not there.
      .catch(() => { if (!cancelled) setGithubWs(null); });
    return () => { cancelled = true; };
  }, [conn, selectedWs, view]);

  // A ref keeps one listener while the handlers change every render.
  const keyHandlerRef = useRef<(event: KeyboardEvent | ClipboardEvent) => void>(() => {});
  const chatRef = useRef<{ find: () => void }>(null);
  keyHandlerRef.current = (event) => {
    if (event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    const context = {
      inEditable: Boolean(target?.closest("input, textarea, select") || (target instanceof HTMLElement && target.isContentEditable)),
      inTerminal: Boolean(target?.closest(".xterm")),
      modalOpen: document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]') !== null
    };
    const redirect = event instanceof KeyboardEvent
      ? redirectsToComposer({
          ...context, key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey,
          altGraph: event.getModifierState("AltGraph"), isComposing: event.isComposing
        })
      : canFocusComposer(context);
    if (redirect) {
      document.querySelector<HTMLElement>("[data-composer]")?.focus();
      return;
    }
    if (!(event instanceof KeyboardEvent)) return;
    const shortcut = shortcutFor({
      key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey,
      inTerminal: context.inTerminal,
      modalOpen: document.querySelector("dialog[open], [role=dialog]") !== null,
      unsaved: document.querySelector("[data-unsaved]") !== null
    });
    if (!shortcut) return;
    event.preventDefault();
    if (shortcut === "palette") {
      if (!wizardOpen) setPaletteOpen((prev) => !prev);
    } else if (shortcut === "sidebar") setSidebarOpen((prev) => !prev);
    else if (shortcut === "find") {
      if (view === "chat" && !context.modalOpen) chatRef.current?.find();
    } else toggleTerminal();
  };
  useEffect(() => {
    const root = document.documentElement;
    const keyboard = () => root.setAttribute("data-keyboard", "");
    const pointer = () => root.removeAttribute("data-keyboard");
    const onKeyDown = (event: KeyboardEvent) => keyHandlerRef.current(event);
    const onPaste = (event: ClipboardEvent) => keyHandlerRef.current(event);
    window.addEventListener("keydown", keyboard, true);
    window.addEventListener("pointerdown", pointer, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", keyboard, true);
      window.removeEventListener("pointerdown", pointer, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("paste", onPaste);
      pointer();
    };
  }, []);

  const navigateHandlerRef = useRef<(target: NotificationTarget) => void>(() => {});
  navigateHandlerRef.current = (target) => {
    if (document.querySelector("[data-unsaved]") !== null) {
      toast.info("Your changes are not saved.");
      return;
    }
    if (target.view === "task") {
      if (!tasks.some((entry) => entry.id === target.targetId)) {
        toast.info("That task is no longer available.");
        return;
      }
      if (target.workspaceId !== selectedWs) selectWorkspace(target.workspaceId);
      setView("task");
      openTask(target.targetId, target.workspaceId);
    } else if (target.view === "chat") {
      if (target.workspaceId !== selectedWs) selectWorkspace(target.workspaceId);
      showChat(target.targetId);
    } else if (target.view === "specs") {
      if (target.workspaceId !== selectedWs) selectWorkspace(target.workspaceId);
      selectSpec(target.targetId, target.workspaceId);
      setView("specs");
    }
  };
  useEffect(() => {
    return window.acpBridge.notifications.onNavigate((target) => navigateHandlerRef.current(target));
  }, []);

  function toggleTerminal() {
    if (!canOpenWorktree || view === "specs") return;
    // Behind a closed panel an open terminal is only shown, not closed.
    if (!inspectorOpen) {
      dispatchInspector("toggle");
      setTerminalOpen(true);
    } else setTerminalOpen((prev) => !prev);
  }

  // These dialogs show their own errors so the message is within keyboard reach.
  useEffect(() => {
    if (!error || wizardOpen || settingsOpen || issueOpen || pullRequestOpen || (setupError && showSetupBanner)) return;
    const { id, title, description, details } = toastFor(error);
    // Sonner measures a toast only when its content is replaced: a <details> that opens by itself spills out of it.
    const show = (open: boolean) => toast.error(title, {
      id, duration: Infinity, closeButton: true,
      description: (<>
        <p className="max-h-[40vh] overflow-y-auto whitespace-pre-line [overflow-wrap:anywhere]">{description}</p>
        {details && (<>
          <button type="button" className="cursor-pointer underline" aria-expanded={open} onClick={() => show(!open)}>
            {open ? "Hide details" : "Details"}
          </button>
          {open && <p className="q-blur-swap max-h-40 overflow-y-auto font-mono [overflow-wrap:anywhere]">{details}</p>}
        </>)}
      </>)
    });
    show(false);
    setError(null);
  }, [error, wizardOpen, settingsOpen, issueOpen, pullRequestOpen, setupError, showSetupBanner, setError]);

  function showChat(id: string) {
    setSelectedChatId(id);
    setView("chat");
  }

  function newChat() {
    setView("chat");
    dispatchInspector("newChat");
    const workspaceId = selectedWs;
    handleNewChat(activeChat ? undefined : { leadSelection: lead.value, workerSelection: worker.value },
      (chatId) => setChatPermissionModes((prev) => moveChoice(prev, workspaceId, chatId)));
  }

  function openTask(id: string, currentWorkspace = selectedWs) {
    // The inbox lists every project: show the task's own one.
    const task = tasks.find((entry) => entry.id === id);
    if (task && task.workspaceId !== currentWorkspace) {
      selectWorkspace(task.workspaceId);
      // The open chat or spec belongs to the project being left.
      setView("task");
    }
    if (taskWaitingForModel(id)) setView("task");
    selectTask(id);
    dispatchInspector("userSelectsTask");
  }


  function pickProfile(id: TaskProfileId) {
    setView("task");
    selectTask(null);
    selectProfile(id);
  }

  const logText = runIds.map((runId, index) => {
    const run = detailRuns?.find((entry) => entry.id === runId);
    const meta = [run?.membershipId ?? run?.provider ?? runId, run?.model && modelName(run.model), run?.effort].filter(Boolean).join(" · ");
    const header = `--- ${run?.handoffFromRunId ? "Handoff → " : ""}Run ${index + 1} (${meta}) ---`;
    return [header, ...(logsByRun[runId] ?? []).map((entry) => `[${entry.stream}] ${entry.line}`)].join("\n");
  }).join("\n\n");


  const mainBranchOf = (task: Task | undefined) =>
    task?.baseBranch ?? workspaces.find((entry) => entry.id === task?.workspaceId)?.mainBranch ?? "main";
  const failure = activeTask && failureText(activeTask);
  const checkNotices = failure ? [...notices, { id: -1, text: failure }] : notices;
  const warningFor = (task: Task) => conflictWarning(rebaseStatus[task.id], mainBranchOf(task));
  // Only while it still waits: the status of a task that moved on is dropped a little later.
  const activeRebase = activeTask?.status === "ready_to_merge" && !activeTask.mergeQueuedAt ? rebaseStatus[activeTask.id] : undefined;
  const boxKey = draftKey({ mode, chatId: activeChat?.id, taskId: selectedTaskId, workspaceId: selectedWs });
  const composerText = view === "chat" ? drafts[boxKey] ?? "" : mode === "guide" ? instruction : prompt;
  const chips = skillChips[boxKey] ?? [];
  const queuedNote = mode === "guide" && activeTask?.status === "queued";
  function addComposerSkill(skill: SkillRef) {
    if (queuedNote) return;
    if (view === "specs") setView("chat");
    setSkillChips((prev) => addSkill(prev, boxKey, skill));
  }

  function storePresets(next: Preset[]) {
    setPresets(next);
    savePresets(next);
  }

  function applyPreset(preset: Preset) {
    pickProfile(preset.profile);
    setTaskSelection(preset.selection ?? { mode: "auto" });
    setPermissionMode(preset.permissionMode);
    applyPresetSkills(preset, draftKey({ mode: "newTask", workspaceId: selectedWs }));
  }

  function applyPresetSkills(preset: Preset, key: string) {
    const skillsHere = presetSkills(preset, selectedWs);
    if (skillsHere.length < preset.skills.length) toast.info(taskPresetCopy.skillsLeftOut);
    setSkillChips((prev) => ({ ...prev, [key]: skillsHere }));
  }

  // A preset's model is the task model: in a chat that is the worker, and the chat stays open.
  // A refused model (paused chat, retired model) leaves the rest of the preset unapplied.
  async function applyChatPreset(preset: Preset) {
    const key = boxKey;
    if (!await changeWorker(preset.selection ?? { mode: "auto" })) return;
    setChatPermissionMode(preset.permissionMode);
    applyPresetSkills(preset, key);
  }

  // The menu stays open, so the next click must build on the choice still being saved.
  async function saveChatModel(chatId: string, role: "leadSelection" | "workerSelection", selection: ModelSelection) {
    setSavingModels((prev) => ({ ...prev, [chatId]: { ...prev[chatId], [role]: selection } }));
    const saved = await handleUpdateChat(chatId, { [role]: selection, revision: leadState?.revision ?? 0 });
    setSavingModels((prev) => prev[chatId]?.[role] === selection
      ? { ...prev, [chatId]: { ...prev[chatId], [role]: undefined } }
      : prev);
    return saved;
  }

  async function changeWorker(selection: ModelSelection) {
    if (activeChat) return saveChatModel(activeChat.id, "workerSelection", selection);
    worker.onChange(selection);
    return true;
  }

  function presetOptions(taskProfile: TaskProfileId, selection: ModelSelection, mode: PermissionMode, onApply: (preset: Preset) => void) {
    return project && (
      <PresetOptions presets={presets} onApply={onApply}
        onSave={(name) => storePresets(upsertPreset(presets, {
          id: crypto.randomUUID(), name, profile: taskProfile, selection, skills: chips, permissionMode: mode, workspaceId: selectedWs
        }))}
        onDelete={(id) => storePresets(presets.filter(preset => preset.id !== id))} />
    );
  }

  const canOpenComposerFromPalette = Boolean(project && (view === "specs" ? !chatPaused : !blocked));
  const chosen = chosenSkills(chips, skills);
  // A note adds to what the task already carries. The service counts again and has the last word.
  const noted = mode === "guide" ? activeTask : undefined;
  const carried = noted && activeDetail
    ? matchSkills(skills ?? [], "").filter(({ name }) => !chips.some((chip) => chip.name === name) &&
      activeDetail.events.some((event) => event.type === "skill.selected" && event.payload.name === name))
    : [];
  const budget = skillBudget({
    profile: noted?.profile ?? (mode === "newTask" ? profile : "quick_fix"),
    task: noted ? `${noted.prompt}\n${composerText.trim()}` : composerText.trim(),
    skills: [...chosen.usable, ...carried]
  });
  const chipsProblem = queuedNote
    ? queuedNoteProblem(activeTask?.status, chips.length, Boolean(note.override))
    : skillsProblem({ count: chips.length, gone: chosen.gone, budget });
  // A preset being applied changes the draft's skills once its model is saved: Send waits for it.
  const canSubmit = !blocked && !(view === "chat" && saving?.workerSelection) && Boolean(composerText.trim()) && !chipsProblem && (
    // An open plan has its own Run, so it is the only one.
    mode === "newTask" ? quick.valid && canStart && !preview : mode === "guide" ? (queuedNote || note.valid) && !steeringTaskId : mode === "chatBusy" ? Boolean(conn && activeChat) : lead.valid && (Boolean(activeChat) || worker.valid) && Boolean(conn && selectedWs));

  function writeComposer(text: string) {
    if (view === "chat") setDrafts((prev) => ({ ...prev, [boxKey]: text }));
    else if (mode === "guide") setInstruction(text);
    else {
      setPrompt(text);
      invalidatePreview();
    }
  }

  async function startQuickTask(taskInput: typeof quickTaskInput) {
    const started = await handleStartTask(taskInput);
    if (started) clearPermissionMode(taskInput.workspaceId);
    return started;
  }

  async function submitComposer() {
    if (mode === "newTask") return void startQuickTask(quickTaskInput);
    if (mode === "guide") {
      if (await handleSteerTask(note.override)) note.clear();
      return;
    }
    const content = composerText.trim();
    const sentSkills = chips.length > 0 ? chips : undefined;
    let key = boxKey;
    writeComposer("");
    setSkillChips((prev) => removeSkills(prev, boxKey, sentSkills));
    const sent = await (mode === "chatBusy" && activeChat && conn
      ? handleQueuedChat(() => daemonApi.queueChatMessage(conn, activeChat.id, content, sentSkills))
      : activeChat && conn
      ? handleChatTurn(() => daemonApi.sendChatMessage(conn, activeChat.id, content, sentSkills))
      : handleStartChat(content, sentSkills, (chatId) => {
        // The new chat takes over what was typed while it was being made.
        const from = key;
        key = draftKey({ mode: "chat", chatId, workspaceId: selectedWs });
        setDrafts((prev) => moveDraft(prev, from, key));
        setSkillChips((prev) => moveSkills(prev, from, key));
        setChatPermissionModes((prev) => moveChoice(prev, selectedWs, chatId));
        lead.clear();
        worker.clear();
      }, { leadSelection: lead.value, workerSelection: worker.value }));
    // A failed send gives the text and its skills back.
    if (sent) return;
    setDrafts((prev) => restoreFailed(prev, key, content));
    setSkillChips((prev) => (sentSkills ?? []).reduce((next, skill) => addSkill(next, key, skill), prev));
  }

  /** Takes the waiting message back into the box, unless it was sent meanwhile. */
  function editQueued(chatId: string) {
    if (!conn) return;
    const key = boxKey;
    void handleQueuedChat(async () => {
      const { session, removed } = await daemonApi.dropQueuedChatMessage(conn, chatId);
      setDrafts((prev) => withRemoved(prev, key, removed));
      setSkillChips((prev) => (removed?.skills ?? []).reduce((next, skill) => addSkill(next, key, skill), prev));
      return { session };
    });
  }

  const chatInstalls = openInstalls(skillInstalls.requests, skillInstalls.results).filter((request) => request.chatSessionId === activeChat?.id);
  const activityRuns = runIds.map((id) => ({ id }));
  const { loading: detailLoading, detailError, diffError, ready } = detailState(selectedTaskId, activeDetail, detailFailed);

  const notesPanel = selectedWs ? (
    <div className="flex min-h-0 flex-1 flex-col [&>section]:max-h-full">
      <MemoryPanel
        key={selectedWs}
        problems={problems.workspaceId === selectedWs ? problems.items : []}
        onSaveProblem={handleSaveProblem}
        onIgnoreProblem={handleIgnoreProblem}
        items={memory.workspaceId === selectedWs ? memory.items : []}
        filter={memoryFilter}
        onFilterChange={setMemoryFilter}
        onAdd={(body) => handleMemoryWrite((c) => daemonApi.addMemory(c, selectedWs, body))}
        onSupersede={(id, body: CreateMemoryInput) => handleMemoryWrite((c) => daemonApi.supersedeMemory(c, id, body))}
      />
    </div>
  ) : <p className="p-3 text-xs text-muted-foreground">Add a project to keep notes.</p>;

  const vaultConnected = Boolean(vaultConfig?.rootPath && project);
  const taskFinished = activeTask?.status === "ready_to_merge" || activeTask?.status === "done";
  const workspaceVaultSyncs = selectedWs ? (vaultSyncsByWs[selectedWs] ?? []) : [];
  const taskScopedVaultSyncs = selectedTaskId
    ? workspaceVaultSyncs.filter((sync) => sync.taskId === selectedTaskId)
    : [];
  const inspectorVaultSync = pickDisplayedVaultSync(workspaceVaultSyncs, null);
  const taskVaultSync = selectedTaskId ? pickDisplayedVaultSync(taskScopedVaultSyncs, selectedTaskId) : null;
  const renderVaultCard = (
    sync: typeof inspectorVaultSync,
    scopedList: typeof workspaceVaultSyncs,
    taskId?: string,
    allowPropose = true
  ) => {
    if (!vaultConnected || !project) return null;
    const currentSubpath = project.vaultSubpath;
    if (!currentSubpath && !sync) return null;
    const targetLabel = currentSubpath ?? sync?.vaultSubpath ?? "";
    const previousUndoable = previousUndoableVaultSync(scopedList, sync?.id ?? null);
    return (
      <VaultSyncCard
        vaultSubpath={targetLabel}
        sync={sync}
        previousUndoable={previousUndoable}
        canPropose={Boolean(currentSubpath && allowPropose)}
        canApply={Boolean(currentSubpath && sync?.vaultSubpath === currentSubpath)}
        busy={vaultSyncBusy}
        disabled={!conn || outdatedDaemon}
        error={vaultSyncError}
        onClearError={clearVaultSyncError}
        onPropose={() => handleStartVaultSync(project.id, taskId)}
        onApply={handleApplyVaultSync}
        onDiscard={handleDiscardVaultSync}
        onUndo={handleUndoVaultSync}
      />
    );
  };
  const inspectorVaultCard = renderVaultCard(inspectorVaultSync, workspaceVaultSyncs, undefined, true);
  const taskVaultCard = renderVaultCard(
    taskVaultSync,
    taskScopedVaultSyncs,
    selectedTaskId ?? undefined,
    Boolean(selectedTaskId && taskFinished)
  );
  const showTaskVaultCard = view === "task" && Boolean(taskVaultCard) && Boolean(
    (project?.vaultSubpath && taskFinished) || taskVaultSync !== null
  );
  const showInspector = isInspectorVisible(inspectorOpen, view);
  const servicePort = (() => {
    if (!conn?.baseUrl) return null;
    try {
      return new URL(conn.baseUrl).port || null;
    } catch {
      return null;
    }
  })();
  const workerMenu = {
    permissionMode,
    onPermissionModeChange: (next: PermissionMode) => {
      setPermissionMode(next);
      invalidatePreview();
    },
    outdatedDaemon,
    providers
  };
  function selectSidebarTask(task: Task) {
    setView(sidebarView(view, "selectTask"));
    openTask(task.id);
  }
  const sessionStartedAtRef = useRef(Date.now());
  const activeChatId = activeChat?.id ?? null;
  const activeChatStatus = activeChat?.status ?? null;
  const isChatRunning = activeChatStatus === "running";
  const activeWorkers = selectActiveWorkers(tasks, selectedWs, {
    providers,
    sessionStartedAtMs: sessionStartedAtRef.current,
    waitingForModel: taskWaitingForModel,
    steeringTaskIds
  });
  const chatMessages = activeChatId ? messagesByChat[activeChatId] : undefined;
  const history = useMemo(() => promptHistory({ view, mode, workspaceId: selectedWs, messages: chatMessages ?? noMessages, tasks }),
    [view, mode, chatMessages, tasks, selectedWs]);
  const stream = activeChatId ? streamingByChat[activeChatId] ?? "" : "";
  const visibleChecks = activeChecks.filter(check => check.status !== "dismissed");
  const emptyChat = view === "chat" && (!activeChat || !conn ||
    (chatMessages?.length === 0 && (chatPaused || !stream) && !isChatRunning && !chatInstalls.length && !visibleChecks.length));
  const igor = useIgor({
    workspace: selectedWs, chat: activeChatId, empty: emptyChat, verificationFailure,
    tasks: activeWorkers.items.map(item => item.task), checks: activeChecks
  }, {
    waitingApproval: !blocked && pendingApprovals(inboxItems).length > 0,
    reviewing: Boolean(verifyingTaskId || runningCheckId) || activeChecks.some(check => check.status === "running") ||
      activeWorkers.items.some(item => item.task.status === "verifying"),
    activeWorkers: activeWorkers.counts.working,
    thinking: isChatRunning && !stream
  }, appearance.showIgor, appearance.reduceMotionOverride);
  // One Igor at a time: the empty chat's welcome, else the chosen dock.
  const companion = (size: number) => appearance.showIgor && <IgorAvatar {...igor} size={size} />;
  const igorStatus = igorStatusLabel(igor.state);
  const teamCompanion = view === "chat" && !emptyChat && appearance.igorPlacement === "team-card" && companion(64);
  const sidebarIgor = !emptyChat && appearance.igorPlacement === "sidebar" && appearance.showIgor &&
    <IgorStatusCard companion={companion(84)} status={igorStatus} />;
  return (
    <MotionConfig reducedMotion={appearance.reduceMotionOverride ? "always" : "user"}>
    <div className="relative flex h-screen flex-col overflow-hidden bg-frame font-sans text-sm text-foreground">
      <TitleBar onOpenPalette={() => setPaletteOpen(true)} onToggleSidebar={() => setSidebarOpen((prev) => !prev)} sidebarOpen={sidebarOpen}>
        {view !== "specs" && (
          <Button variant={showInspector ? "secondary" : "ghost"} size="xs" aria-pressed={showInspector} onClick={() => dispatchInspector("toggle")}>
            <PanelRight aria-hidden="true" />Changes
          </Button>
        )}
      </TitleBar>
      <UpdateBanner />
      {conn?.outdated && (
        <div role="status" className="border-b border-attention/40 bg-card px-3 py-2 text-attention">
          The background service is from another version of the app. When running tasks are finished, open Settings, choose Stop background service and quit, then start the app again.
        </div>
      )}
      <div className="relative flex min-h-0 flex-1">
        <Sidebar
          igorDock={sidebarIgor}
          open={sidebarOpen} workspaceId={selectedWs} chats={workspaceChats} tasks={tasks} view={view}
          selectedChatId={selectedChatId} selectedTaskId={selectedTaskId} canCreate={Boolean(conn && selectedWs)}
          onNewChat={newChat} onNewTask={() => { setView("task"); selectTask(null); }}
          onWrite={() => document.querySelector<HTMLElement>("[data-composer]")?.focus()} onSelectChat={showChat}
          onSelectTask={selectSidebarTask}
          onRenameChat={(id, title) => handleUpdateChat(id, { title })}
          onDeleteChat={handleDeleteChat}
          onArchiveTask={handleArchiveTask}
          onDeleteTask={handleDeleteTask}
          onOpenSpecs={() => setView("specs")} onOpenSettings={openSettings}
          warningFor={warningFor} taskWaitingForModel={taskWaitingForModel}
          accounts={<AccountsStrip providers={providers} checking={checkingHealth} onCheckHealth={handleCheckHealth} onResetCooldown={handleResetCooldown}
            onAddAccount={conn ? () => setAddAccountOpen(true) : undefined}
            canAddAccount={Boolean(conn && !conn.outdated)}
            addAccountHint={conn?.outdated ? "Restart the background service to add an account." : undefined} />}
        />
        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-canvas">
          {/* Stays mounted so a typed request and resolutions survive a mode switch. */}
          <div className={view === "specs" ? cn(column, "flex-1 pt-3") : "hidden"}>
            <SpecPanel key={selectedWs} specs={workspaceSpecs} selectedId={selectedSpecId} onSelect={selectSpec}
              notice={selectedSpec && quotaCard("spec", selectedSpec.id, specData?.selectionState, specPaused ? specData.pauseId : undefined)}
              request={requests[selectedWs] ?? ""}
              onRequestChange={text => setRequests(prev => ({ ...prev, [selectedWs]: text }))}
              modelPicker={draftPicker("Spec model", specChoice)} pinnedModel={specChoice.value.mode === "pinned"}
              canCreate={Boolean(conn && selectedWs && specChoice.valid)}
              onCreate={async request => {
                const created = await handleCreateSpec(request, undefined, { selection: specChoice.override });
                if (created) {
                  selectSpec(created.id);
                  specChoice.clear();
                }
                return created;
              }} onApprove={handleApproveSpec}
              inputsBySpec={resolutionsBySpec}
              onInput={(specId, id, text) => setResolutionsBySpec((prev) => ({ ...prev, [specId]: { ...prev[specId], [id]: text } }))} />
          </div>
          {view === "chat" && (activeChat && conn ? (
              <ChatView
                ref={chatRef}
                key={activeChat.id}
                header={<>
                  <h1 className="min-w-0 flex-1 truncate text-sm font-semibold" title={activeChat.title}>{activeChat.title}</h1>
                  {originalChat && (
                    <TooltipProvider delayDuration={400}>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={() => showChat(originalChat.id)}>
                            <ArrowLeft aria-hidden="true" />
                            <span className="@max-[640px]:sr-only">Open original</span>
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="bottom">Open original</TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  )}
                  {folderBadge(project?.attachedFolders ?? [])}
                  <UsagePopover conn={conn} chatId={activeChat.id} />
                </>}
                companionStatus={igorStatus}
                paused={chatPaused} accountLabels={accountLabels}
                conn={conn}
                workspaceId={selectedWs}
                workspaceRoot={project?.rootPath ?? null}
                vaultRoot={vaultConfig?.rootPath ?? null}
                attachedFolders={project?.attachedFolders?.map((folder) => folder.path)}
                activeWorkers={activeWorkers}
                empty={emptyChat}
                companion={emptyChat ? companion(116) : teamCompanion}
                taskWaitingForModel={taskWaitingForModel}
                messages={chatMessages ?? noMessages}
                loading={!chatMessages}
                tasks={tasks}
                warningFor={warningFor}
                streamingText={stream}
                selectedTaskId={selectedTaskId}
                running={activeChat.status === "running"}
                onSelectTask={openTask}
                onViewChanges={(id) => {
                  openTask(id);
                  ui.setTab("diff");
                }}
                onBranch={async (messageId) => {
                  if (await handleBranchChat(activeChat.id, messageId)) {
                    setView("chat");
                    requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-composer]")?.focus());
                  }
                }}
                onQuote={blocked ? undefined : (selection) => {
                  const quoted = quoteWithin(composerText, selection, 8000);
                  if (quoted === null) return void toast.error("That is too long to quote. Select less text.");
                  writeComposer(quoted);
                  document.querySelector<HTMLElement>("[data-composer]")?.focus();
                }}
                // Only an empty composer takes an opener: a typed draft is never replaced.
                onSuggest={composerText ? undefined : writeComposer}
                onDiscardTask={(taskId) => void handleDiscardTask(taskId)}
                onSummarizeTask={(taskId) => void handleChatTurn(() => daemonApi.summarizeTaskInChat(conn, activeChat.id, taskId))}
                requests={[
                  ...chatInstalls.map((request) => ({ key: request.id, at: request.createdAt, node: (
                    <InstallCard conn={conn} request={request} installs={skillInstalls} workspaces={workspaces} openWorkspaceId={selectedWs}
                      onGone={() => document.querySelector<HTMLElement>("[role=log]")?.focus()} />
                  ) })),
                  ...visibleChecks.map((check) => ({ key: check.id, at: check.createdAt, node: (
                    <CheckCard check={check}
                      busy={activeChat.status === "running" || runningCheckId !== null}
                      onRun={() => void handleRunCheck(check.id)}
                      onDismiss={() => void handleDismissCheck(check.id)} />
                  ) }))
                ]}
              />
          ) : (
            <div className={cn(column, "flex-1 pt-3")}>
            <EmptyState companion={companion(116)} title={project ? `Ask about ${project.name}` : "Add a project to start"} onSuggest={project && !composerText ? writeComposer : undefined}>
              {project
                ? "The lead reads your repository, plans the work and starts tasks in separate copies of it."
                : "Choose a local git repository from the project menu."}
            </EmptyState>
            </div>
          ))}
          {view === "task" && (
          <div className={cn(column, "flex-1 pt-3")}>
          {activeTask ? (
            <>
              <header className="flex flex-wrap items-start gap-2 px-1">
                <div className="min-w-0 flex-1 basis-32">
                  <h1 className="truncate text-sm font-semibold" title={activeTask.prompt}>{activeTask.prompt}</h1>
                  {latestRun && <p className="truncate text-xs text-subtle-foreground">{[latestRun.membershipId ?? latestRun.provider, latestRun.model ? modelName(latestRun.model) : "default model", latestRun.effort].filter(Boolean).join(", ")}</p>}
                </div>
                <span className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  {activeTaskStatus && (
                    <span aria-live="polite" className="inline-flex items-center gap-1.5">
                      <StatusDot tone={activeTaskStatus.tone} label={activeTaskStatus.label} />
                      {activeTaskStatus.label}
                    </span>
                  )}
                  {activeTask.permissionMode === "full_auto" && (
                    <span className="rounded-full border border-attention/40 bg-attention/10 px-2 py-0.5 text-[11px] font-medium text-attention">
                      {permissionModeLabel(activeTask.permissionMode)}
                    </span>
                  )}
                  {activeTask.permissionMode === "ask" && (
                    <span className="rounded-full border px-2 py-0.5 text-[11px] text-muted-foreground">
                      {permissionModeLabel(activeTask.permissionMode)}
                    </span>
                  )}
                  {folderBadge(activeTaskWorkspace?.attachedFolders ?? [])}
                </span>
                <DiscardTaskButton key={activeTask.id} task={activeTask} onDiscard={() => void handleDiscardTask(activeTask.id)} />
              </header>
              <ActivityView
                key={activeTask.id}
                rows={activityRows(activityRuns, logsByRun, activeDetail?.events ?? [], accountLabels, taskPause?.runId)}
                raw={logText}
                loading={detailLoading}
                running={activeTask.status === "running"}
              />
            </>
          ) : preview ? <div className="flex-1" /> : (
            <EmptyState title="Run a quick task">
              One agent works on it in a separate copy of {project?.name ?? "your repository"}. You review the changes before they are merged.
            </EmptyState>
          )}
          </div>
          )}
          <div className={cn(column, "pt-3 pb-3", view !== "chat" && view !== "task" && "shrink-0")}>
          {view === "chat" && activeChat && quotaCard("chat", activeChat.id, leadState, chatPaused ? activeChat.pauseId : undefined)}
          {view === "task" && activeTask && quotaCard("task", activeTask.id, savedTask, taskPause?.id)}
          <ApprovalBar blocked={blocked} allowFullAutoUpgrade={!outdatedDaemon} items={inboxItems} tasks={tasks} workspaces={workspaces} resolvingId={resolvingInboxId}
            onResolve={handleResolveInbox}
            onInspect={(item) => {
              setView("task");
              openTask(item.taskId);
              ui.setTab(item.kind === "verification_failed" ? "checks" : "diff");
            }} />
          {showTaskVaultCard && (
            <div className="max-h-[35vh] min-w-0 shrink-0 overflow-y-auto">{taskVaultCard}</div>
          )}
          {showSetupBanner && project && setupProposal && (
            <div className="max-h-[35vh] min-w-0 shrink-0 overflow-auto">
              <ProjectSetupCard key={project.id} mode="banner" proposal={setupProposal} projectName={project.name}
                saving={savingSetup} error={setupError} onSave={saveSetup}
                draft={activeSetupDraft} onDraftChange={(next) => updateSetupDraft(project.id, next)}
                onClearError={() => { if (setupErrorWorkspaceId === selectedWs) setError(null); }}
                onDismiss={() => {
                  setError(null);
                  setDismissedSetupIds((prev) => dismissSetupId(prev, selectedWs));
                }} />
            </div>
          )}
          {/* Outside the composer: a paused chat hides that, and Continue still sends this. */}
          {view === "chat" && conn && activeChat?.queued && (
            <QueuedMessage key={activeChat.id} text={activeChat.queued.content} skills={activeChat.queued.skills} stamp={activeChat.updatedAt}
              replying={activeChat.status === "running"} canSendNow={activeChat.status !== "awaiting_model"}
              onSendNow={() => handleQueuedChat(() => daemonApi.sendQueuedChatMessage(conn, activeChat.id))}
              onEdit={() => editQueued(activeChat.id)}
              onRemove={() => void handleQueuedChat(() => daemonApi.dropQueuedChatMessage(conn, activeChat.id))} />
          )}
          {view !== "specs" && !blocked && (<>
            {view === "task" && mode === "newTask" && activeTask && instruction.trim() && (
              <p className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
                <span className="min-w-0 truncate" title={instruction}>Unsent note: {instruction}</span>
                <Button size="xs" variant="outline" onClick={() => {
                  // A draft already there is kept, with the note after it.
                  const noteKey = draftKey({ mode: "guide", taskId: activeTask.id, workspaceId: selectedWs });
                  setDrafts((prev) => moveDraft(prev, noteKey, boxKey));
                  setSkillChips((prev) => moveSkills(prev, noteKey, boxKey));
                  invalidatePreview();
                }}>Use as a new task</Button>
              </p>
            )}
            <Drawer className="min-h-0 overflow-auto">
              {mode === "newTask" && view === "task" && preview && (
                <PlanDrawer key={preview.revision} input={preview.input} preview={preview.result} providers={providers}
                  starting={starting} onCancel={invalidatePreview} onRun={(planned) => void startQuickTask(planned)} />
              )}
            </Drawer>
            <Composer
              view={view}
              hasProject={Boolean(project)}
              onView={setView}
              mode={mode}
              taskId={selectedTaskId}
              draftId={boxKey}
              workspaceId={selectedWs}
              history={history}
              value={composerText}
              onChange={writeComposer}
              onSubmit={() => void submitComposer()}
              canSubmit={canSubmit}
              skills={queuedNote ? undefined : skills ?? []}
              searchFiles={async (query) => conn && project ? (await daemonApi.searchFiles(conn, project.id, query)).files : []}
              chosen={{ refs: chips, gone: chosen.gone, budget, problem: chipsProblem }}
              onAddSkill={addComposerSkill}
              onRemoveSkill={(skill) => setSkillChips((prev) => removeSkill(prev, boxKey, skill))}
              busyLabel={mode === "newTask" && starting ? "Starting..." : mode === "guide" && steeringTaskId ? STEERING_STATUS.label : null}
              onStop={view === "chat"
                ? (activeChat?.status === "running" ? () => handleStopChat(activeChat.id) : undefined)
                : (activeTask?.status === "running" || activeTask?.status === "queued" || activeTask?.mergeQueuedAt ? handleStopTask : undefined)}
              onAttachFolder={project ? openProjectSettings : undefined}
              onAttachFiles={conn && !conn.outdated && project
                ? (files) => collectAttachmentRefs(conn, project.id, files, window.acpBridge.pathForFile, view === "chat" ? "chat" : "worker")
                : undefined}
              controls={view === "chat" ? (
                <ComposerModelMenu key={lead.key} {...picker} appliesNextTurn={Boolean(leadState?.nextSelection)}
                  model={{
                    value: saving?.leadSelection ?? lead.value,
                    disabled: activeChat?.status === "awaiting_model",
                    onChange: leadSelection => activeChat
                      ? saveChatModel(activeChat.id, "leadSelection", leadSelection)
                      : lead.onChange(leadSelection)
                  }}
                  worker={{
                    value: workerValue,
                    onChange: changeWorker
                  }}
                  settings={{
                    permissionMode: chatPermissionMode,
                    onPermissionModeChange: setChatPermissionMode,
                    outdatedDaemon,
                    providers,
                    autoWake: activeChat?.autoWake,
                    onAutoWakeChange: activeChat ? (autoWake) => handleUpdateChat(activeChat.id, { autoWake }) : undefined,
                    actions: (activeChat || project) && <>
                      {activeChat && (
                        <ChatWork key={activeChat.id} {...picker} inherited={workerValue} defaultPermissionMode={chatPermissionMode} outdated={outdatedDaemon}
                          saved={chatWorkDrafts[activeChat.id]}
                          onSavedChange={(next) => setChatWorkDrafts((prev) => ({ ...prev, [activeChat.id]: next }))}
                          onStart={async (kind, request, selection, permissionMode) => {
                            const options = { chatSessionId: activeChat.id, selection };
                            if (kind === "task") return Boolean(await handleStartTask({
                              workspaceId: selectedWs, profile: "quick_fix", prompt: request, permissionMode, ...options
                            }));
                            const spec = await handleCreateSpec(request, undefined, options);
                            if (spec) showCreatedSpec(spec);
                            return Boolean(spec);
                          }} />
                      )}
                      {presetOptions("quick_fix", workerValue, chatPermissionMode, applyChatPreset)}
                    </>
                  }}
                />
              ) : mode === "guide" && !queuedNote ? (
                <ComposerModelMenu key={note.key} {...picker} model={note} />
              ) : mode === "newTask" ? (
                <ComposerModelMenu key={quick.key} {...picker} model={{ value: taskSelection, onChange: setTaskSelection }}
                  settings={{ ...workerMenu, actions: <>
                    <ComposerSelect label="Task type" value={profile} onChange={(id) => selectProfile(id as TaskProfileId)}>
                      {Object.values(TASK_PROFILES).map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
                    </ComposerSelect>
                    <Button type="button" size="sm" variant="ghost" disabled={!quick.valid || !canStart || chipsProblem !== null}
                      onClick={() => void handlePreview(quickTaskInput)}>
                      {previewing ? "Previewing..." : "Preview plan"}
                    </Button>
                    {githubWs === selectedWs && (
                      <Button type="button" size="sm" variant="ghost" onClick={() => { setError(null); setIssueOpen(true); }}>From issue</Button>
                    )}
                    {githubWs === selectedWs && !outdatedDaemon && (
                      <Button type="button" size="sm" variant="ghost" onClick={() => {
                        setPopoverOpen("model", false);
                        setError(null);
                        setPullRequestWorkspace(selectedWs);
                      }}>From pull request</Button>
                    )}
                    {presetOptions(profile, taskSelection, permissionMode, applyPreset)}
                  </> }}
                />
              ) : undefined}
            />
          </>)}
          <div className="mt-auto shrink-0">
            <ComposerContextStrip conn={conn} workspaces={workspaces} project={project} tasks={tasks}
              onSelectWorkspace={selectWorkspace} onAddWorkspace={handleAddWorkspace} onSelectTask={selectSidebarTask}
              onSelectBaseBranch={handleUpdateMainBranch} savingMainBranch={savingMainBranch} onError={setError}
              onReloadSettings={project ? () => handleSyncConfig() : undefined}
              onOpenVsCode={canOpenWorktree ? handleOpenVsCode : undefined}
              showSendHint={view !== "specs" && !blocked} />
          </div>
          </div>
        </main>
        <Inspector
          open={showInspector} overlay={ui.overlay} width={ui.panelWidth} onResize={ui.resizePanel}
          tab={ui.tab} onTabChange={ui.setTab} hasNotices={checkNotices.length > 0 || activeRebase?.status === "conflict"}
          panels={{
            diff: (
              <DiffViewer
                key={selectedTaskId}
                diff={activeDetail?.diff ?? ""}
                loadError={detailError ?? diffError}
                onRetry={reloadDetail}
                onLoadFileContents={conn && selectedTaskId
                  ? (filePath, oldPath) => daemonApi.getTaskDiffFile(conn, selectedTaskId, filePath, oldPath)
                  : undefined}
                loading={detailLoading}
                canOpenWorktree={canOpenWorktree}
                terminalOpen={terminalOpen && canOpenWorktree}
                comments={activeDetail?.comments ?? []}
                canComment={Boolean(!taskPause && canOpenWorktree && activeTask && activeTask.status !== "running")}
                submittingComment={submittingComment}
                onOpenVsCode={handleOpenVsCode}
                onToggleTerminal={toggleTerminal}
                onCreateComment={handleCreateComment}
                onResolveComment={handleResolveComment}
                onFixComment={handleFixComment}
              />
            ),
            checks: selectedTaskId ? (
              <ChecksTab key={selectedTaskId} artifacts={activeDetail?.artifacts ?? []} canVerify={canVerify} notices={checkNotices}
                loading={detailLoading} loadError={detailError} diffError={diffError} onRetry={reloadDetail}
                verifying={verifyingTaskId === selectedTaskId || activeTask?.status === "verifying"}
                onVerify={handleVerifyTask}
                canEnqueueMerge={ready && Boolean(activeTask?.status === "ready_to_merge" && activeTask.worktreePath && !activeTask.mergeQueuedAt && !activeTask.prHeadBranch)}
                mergeBlocker={activeDetail?.mergeBlocker ?? null}
                enqueuing={enqueuingTaskId === selectedTaskId} onEnqueueMerge={handleEnqueueMerge}
                rebase={activeRebase} mainBranch={mainBranchOf(activeTask)}
                updating={updatingTaskId === selectedTaskId} onUpdateFromMain={handleUpdateFromMain}
                pullRequest={{
                  prUrl: activeTask?.prUrl ?? null,
                  prHeadBranch: activeTask?.prHeadBranch ?? null,
                  canPublish: ready && Boolean(activeTask?.status === "ready_to_merge" && activeTask.worktreePath && !activeTask.mergeQueuedAt &&
                    activeTask.workspaceId === githubWs),
                  publishing: publishingTaskId === selectedTaskId,
                  busy: publishingTaskId !== null,
                  onPublish: () => { if (ready) void handlePublish(); },
                  canGetComments: Boolean(activeTask?.prUrl && activeTask.workspaceId === githubWs),
                  gettingComments: fetchingComments,
                  onGetComments: (includeOutsiders) => void handleGetReviewComments(includeOutsiders)
                    .then((added) => { if (added) ui.setTab("diff"); }),
                  canGetChecks: Boolean(activeTask?.prUrl && activeTask.workspaceId === githubWs),
                  needsPullRequest: Boolean(activeTask && !activeTask.prUrl && activeTask.workspaceId === githubWs),
                  canFixChecks: Boolean(canOpenWorktree && !taskPause && activeTask && !publishingTaskId &&
                    !["queued", "running", "verifying", "needs_approval"].includes(activeTask.status)),
                  onGetChecks: handleGetFailedChecks,
                  onFixChecks: handleFixChecks
                }} />
            ) : <p className="p-3 text-xs text-muted-foreground">Select a task to see its checks.</p>,
            history: <HistoryTab accountLabels={accountLabels} key={selectedTaskId} runs={detailRuns ?? []} inboxItems={activeDetail?.inboxItems ?? []}
              restore={{
                checkpoints: activeDetail?.checkpoints ?? [],
                defaultPrompt: activeTask?.prompt ?? "",
                canRewind: Boolean(!taskPause && activeTask && !["queued", "running", "verifying"].includes(activeTask.status)),
                modelPicker: draftPicker("Rewind model", rewind),
                modelAvailable: rewind.valid,
                onOpen: rewind.clear,
                onRewind: async (checkpointId, instructions) => {
                  const started = await handleRewind(checkpointId, instructions, rewind.override);
                  if (started) setView("task");
                  return started;
                }
              }} />,
            notes: (
              <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
                {inspectorVaultCard}
                <div className="min-w-0 shrink-0">{notesPanel}</div>
              </div>
            )
          }}
          drawer={
            <Drawer className="flex h-2/5 min-h-0 shrink-0">
              {terminalOpen && conn && selectedTaskId && canOpenWorktree && (
                <WorktreeTerminal conn={conn} taskId={selectedTaskId} />
              )}
            </Drawer>
          }
        />
      </div>
      <SettingsDialog open={settingsOpen} workspace={project}
        tab={settingsTab} onTabChange={(next) => setSettingsTab(next as SettingsTab)}
        onAddAccount={conn ? () => setAddAccountOpen(true) : undefined}
        providers={providers} checking={checkingHealth} onCheckHealth={handleCheckHealth} onResetCooldown={handleResetCooldown}
        serviceOutdated={Boolean(conn?.outdated)} connected={Boolean(conn)} servicePort={servicePort}
        appearance={<AppearanceSection prefs={appearance} onChange={updateAppearance} />}
        vaultSettings={
          <VaultSettingsSection
            config={vaultConfig}
            saving={savingVaultConfig}
            disabled={!conn || outdatedDaemon}
            disabledHint={outdatedDaemon ? "Restart the background service to change vault settings." : undefined}
            error={vaultConfigError}
            onClearError={clearVaultConfigError}
            onSave={handleUpdateVaultConfig}
            modelPicker={vaultConfig?.rootPath ? (
              <ModelPicker
                label="Vault model"
                {...picker}
                value={vaultConfig.selection}
                onChange={(selection) => void handleUpdateVaultConfig({ selection })}
              />
            ) : undefined}
          />
        }
        notes={notesPanel}
        skills={<SkillsView key={selectedWs} conn={conn} project={project} workspaces={workspaces} revision={skillsRevision} onRefresh={refreshSkills} installs={skillInstalls} seen={seenSkills} onSeen={setSeenSkills} />}
        skillsWaiting={skillInstalls.requests.filter((request) => request.status === "pending").length}
        usage={conn ? <UsagePanel conn={conn} providers={providers} /> : <p className="text-muted-foreground">Not connected.</p>}
        onOpenChange={(open) => {
          setSettingsOpen(open);
          if (!open) {
            setError(null);
            clearAttachedFoldersError();
            clearVaultConfigError();
            clearWorkspaceVaultError();
          }
        }}
        error={setupErrorWorkspaceId ? null : error} syncing={syncingConfig} onSync={handleSyncConfig}
        showApprovalSwitch={setupProposal?.exists !== false}
        attachedFolders={project ? (
          <AttachedFoldersSection key={`folders-${project.id}`} workspace={project} saving={savingAttachedFolders} disabled={!conn || Boolean(conn.outdated)}
            disabledHint={conn?.outdated ? "Restart the background service to change attached folders." : undefined}
            error={attachedFoldersError} onClearError={clearAttachedFoldersError}
            onSave={(folders) => handleUpdateAttachedFolders(project.id, folders)} />
        ) : null}
        workspaceVault={project ? (
          <WorkspaceVaultSection key={`vault-${project.id}`} workspace={project} vaultRoot={vaultConfig?.rootPath ?? null}
            saving={savingWorkspaceVault} disabled={!conn || outdatedDaemon}
            disabledHint={outdatedDaemon ? "Restart the background service to change vault settings." : undefined}
            error={workspaceVaultError} onClearError={clearWorkspaceVaultError}
            onSave={(subpath) => handleUpdateWorkspaceVault(project.id, subpath)}
            onOpenNotesSettings={() => setSettingsTab("notes")} />
        ) : null}
        projectSetup={project && setupProposal ? (
          <ProjectSetupCard key={`setup-${project.id}`} mode="settings" proposal={setupProposal} projectName={project.name}
            saving={savingSetup} error={setupError} onSave={saveSetup}
            draft={activeSetupDraft} onDraftChange={(next) => updateSetupDraft(project.id, next)}
            onClearError={() => { if (setupErrorWorkspaceId === selectedWs) setError(null); }} />
        ) : project && setupLoadFailed ? (
          <div role="alert" className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>Could not load project setup.</span>
            <Button type="button" size="xs" variant="outline" onClick={() => setSetupRevision((r) => r + 1)}>Retry</Button>
          </div>
        ) : null} />
      <AddAccountDialog open={addAccountOpen} onOpenChange={setAddAccountOpen} conn={conn} providers={providers} />
      <Toaster position="bottom-right" />
      {issueOpen && conn && (
        <IssueDialog modelPicker={draftPicker("Issue model", issueChoice)} modelAvailable={issueChoice.valid}
          pinnedModel={issueChoice.value.mode === "pinned"} conn={conn} workspaceId={selectedWs} initialInstructions={prompt} busy={starting} error={error}
          onStartTask={async (instructions, issue) => {
            setError(null);
            return Boolean(await handleStartTask({ ...quickTaskInput, permissionMode: "auto_edit", prompt: instructions, issue, selection: issueChoice.value }));
          }}
          onWriteSpec={async (instructions, issue) => {
            setError(null);
            const spec = await handleCreateSpec(instructions, issue, { selection: issueChoice.value });
            if (spec) showCreatedSpec(spec);
            return Boolean(spec);
          }}
          onClose={() => { setIssueOpen(false); issueChoice.clear(); setError(null); }} />
      )}
      {pullRequestOpen && conn && project && (
        <PullRequestDialog key={project.id} conn={conn} workspaceId={project.id} mainBranch={project.mainBranch}
          canStart={quick.valid} busy={starting} error={error} onClearError={() => setError(null)}
          onStartTask={async (pullRequest) => Boolean(await handleStartTask({
            ...quickTaskInput, prompt: "Address this pull request.", pullRequest
          }))}
          onClose={() => { setPullRequestWorkspace(null); setError(null); }} />
      )}
      {wizardOpen && (
        <SetupWizard
          providers={providers}
          workspaces={workspaces}
          workspaceId={selectedWs}
          tasks={tasks}
          detail={activeDetail}
          error={error}
          starting={starting}
          onClearError={() => setError(null)}
          onCheckHealth={handleCheckHealth}
          onAddWorkspace={handleAddWorkspace}
          onPreview={handleWizardPreview}
          onStart={handleStartTask}
          onClose={() => setWizardOpen(false)}
        />
      )}
      {paletteOpen && (
        <CommandPalette
          workspaces={workspaces}
          chats={chats}
          tasks={tasks}
          skills={canOpenComposerFromPalette && !queuedNote ? skills ?? [] : []}
          presets={project ? presets : []}
          currentTask={view === "task" ? activeTask : undefined}
          onSelectWorkspace={selectWorkspace}
          onAddWorkspace={handleAddWorkspace}
          onSelectProfile={pickProfile}
          onOpenVsCode={handleOpenVsCode}
          onToggleTerminal={view !== "specs" ? toggleTerminal : undefined}
          onCheckHealth={handleCheckHealth}
          onNewChat={conn && selectedWs ? newChat : undefined}
          onToggleChanges={view !== "specs" ? () => dispatchInspector("toggle") : undefined}
          onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
          onOpenSettings={openSettings}
          onOpenChat={(id) => {
            const chat = chats.find((entry) => entry.id === id);
            if (!chat) return;
            if (chat.workspaceId !== selectedWs) selectWorkspace(chat.workspaceId);
            showChat(id);
          }}
          onOpenTask={(id) => {
            setView("task");
            openTask(id);
          }}
          onAddSkill={addComposerSkill}
          onChangeModel={canOpenComposerFromPalette && !queuedNote ? () => {
            if (view === "specs") setView("chat");
            // Let the palette finish closing and the composer mount before opening its menu.
            openComposerPopoverNextFrame("model");
          } : undefined}
          onManageSkills={() => {
            setSettingsTab("skills");
            setSettingsOpen(true);
          }}
          onArchive={handleArchiveTask}
          onApplyPreset={applyPreset}
          canOpenWorktree={canOpenWorktree}
          onClose={() => setPaletteOpen(false)}
        />
      )}
    </div>
    </MotionConfig>
  );
}
