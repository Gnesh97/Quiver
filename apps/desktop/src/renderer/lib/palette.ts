import { TASK_PROFILES, type ChatSession, type SkillRef, type SkillSummary, type Task, type TaskProfileId, type Workspace } from "@acp/shared";
import { skillScopeLabel, taskPresetCopy } from "./copy";
import type { Preset } from "./presets";
import { usableSkills } from "./skill-input";

export interface PaletteAction {
  key: string;
  group: "Go to" | "New task" | "This task" | "Skills" | "Presets" | "App";
  label: string;
  /** More text to search than the label shows. */
  search?: string;
  run: () => void;
}

type CurrentTask = Pick<Task, "id" | "status" | "archivedAt">;

export interface PaletteInput {
  workspaces: Pick<Workspace, "id" | "name" | "rootPath">[];
  chats: Pick<ChatSession, "id" | "title">[];
  tasks: (CurrentTask & Pick<Task, "prompt">)[];
  skills: SkillSummary[];
  presets: Preset[];
  currentTask?: CurrentTask;
  canOpenWorktree: boolean;
  onSelectWorkspace: (id: string) => void;
  onAddWorkspace?: () => void;
  onSelectProfile: (id: TaskProfileId) => void;
  onOpenVsCode: () => void;
  onToggleTerminal?: () => void;
  onCheckHealth: () => void;
  onNewChat?: () => void;
  onToggleChanges?: () => void;
  onToggleSidebar: () => void;
  onOpenSettings: () => void;
  onOpenChat: (id: string) => void;
  onOpenTask: (id: string) => void;
  onAddSkill: (skill: SkillRef) => void;
  onChangeModel?: () => void;
  onManageSkills: () => void;
  onArchive: (id: string) => void;
  onApplyPreset: (preset: Preset) => void;
}

export function paletteActions(input: PaletteInput): PaletteAction[] {
  const { currentTask, onNewChat, onAddWorkspace, onToggleTerminal, onToggleChanges, onChangeModel } = input;
  const canArchive = currentTask && !currentTask.archivedAt && (currentTask.status === "done" || currentTask.status === "failed");
  const add = (group: PaletteAction["group"], key: string, label: string, run: () => void): PaletteAction => ({ group, key, label, run });

  return [
    ...input.workspaces.map(({ id, name, rootPath }) => add("Go to", `workspace:${id}`, `Project: ${name} (${rootPath})`, () => input.onSelectWorkspace(id))),
    ...input.chats.map(({ id, title }) => add("Go to", `chat:${id}`, `Chat: ${title}`, () => input.onOpenChat(id))),
    ...input.tasks.map(({ id, prompt, archivedAt }) => {
      const title = prompt.replace(/\s+/g, " ").trim();
      const summary = title.length > 100 ? `${title.slice(0, 100)}...` : title;
      return { ...add("Go to", `task:${id}`, `Task: ${summary}${archivedAt ? " (archived)" : ""}`, () => input.onOpenTask(id)), search: title };
    }),
    ...Object.values(TASK_PROFILES).map(({ id, label }) => add("New task", `profile:${id}`, `New task: ${label}`, () => input.onSelectProfile(id))),
    ...(canArchive ? [add("This task", "archive-task", "Archive this task", () => input.onArchive(currentTask.id))] : []),
    ...(input.canOpenWorktree ? [
      add("This task", "vscode", "Open in editor", input.onOpenVsCode),
      ...(onToggleTerminal ? [add("This task", "terminal", "Show or hide the terminal", onToggleTerminal)] : [])
    ] : []),
    ...usableSkills(input.skills).map(({ scope, name }) => add("Skills", `skill:${scope}:${name}`,
      `Add skill: ${name} (${skillScopeLabel(scope)})`, () => input.onAddSkill({ scope, name }))),
    add("Skills", "manage-skills", "Manage skills", input.onManageSkills),
    ...input.presets.map(preset => add("Presets", `preset:${preset.id}`, taskPresetCopy.apply(preset.name), () => input.onApplyPreset(preset))),
    ...(onNewChat ? [add("App", "new-chat", "New chat", onNewChat)] : []),
    ...(onAddWorkspace ? [add("App", "add-project", "Add project", onAddWorkspace)] : []),
    ...(onChangeModel ? [add("App", "change-model", "Change model", onChangeModel)] : []),
    ...(onToggleChanges ? [add("App", "changes", "Show or hide changes", onToggleChanges)] : []),
    add("App", "sidebar", "Show or hide the sidebar", input.onToggleSidebar),
    add("App", "settings", "Open settings", input.onOpenSettings),
    add("App", "health", "Check AI accounts again", input.onCheckHealth)
  ];
}
