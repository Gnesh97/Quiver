import { TASK_PROFILES, TaskStatusSchema, type SkillSummary } from "@acp/shared";
import { expect, it, vi } from "vitest";
import { paletteActions, type PaletteInput } from "./palette";
import type { Preset } from "./presets";

const skill: SkillSummary = {
  scope: "global", name: "review", description: "Review changes", dir: "", hash: "",
  enabled: true, trusted: true, cost: 0, hasScripts: false, files: [], error: null
};

function input(overrides: Partial<PaletteInput> = {}): PaletteInput {
  return {
    workspaces: [{ id: "project1", name: "Project one", rootPath: "/project" }],
    chats: [{ id: "chat1", title: "Plan the fix" }],
    tasks: [{ id: "task1", prompt: "Fix the build", status: "done", archivedAt: "2026-01-01T00:00:00Z" }],
    skills: [],
    presets: [],
    canOpenWorktree: true,
    onSelectWorkspace: vi.fn(),
    onAddWorkspace: vi.fn(),
    onSelectProfile: vi.fn(),
    onOpenVsCode: vi.fn(),
    onToggleTerminal: vi.fn(),
    onCheckHealth: vi.fn(),
    onNewChat: vi.fn(),
    onToggleChanges: vi.fn(),
    onToggleSidebar: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenChat: vi.fn(),
    onOpenTask: vi.fn(),
    onAddSkill: vi.fn(),
    onChangeModel: vi.fn(),
    onManageSkills: vi.fn(),
    onArchive: vi.fn(),
    onApplyPreset: vi.fn(),
    ...overrides
  };
}

it("keeps every existing command and opens chats and archived tasks from Go to", () => {
  const props = input();
  const actions = paletteActions(props);
  expect(actions.map(({ key }) => key)).toEqual(expect.arrayContaining([
    "new-chat", "add-project", "workspace:project1",
    ...Object.keys(TASK_PROFILES).map(id => `profile:${id}`),
    "vscode", "terminal", "changes", "sidebar", "settings", "health"
  ]));

  const chat = actions.find(({ key }) => key === "chat:chat1");
  const task = actions.find(({ key }) => key === "task:task1");
  expect(chat).toMatchObject({ group: "Go to", label: expect.stringContaining("Plan the fix") });
  expect(task).toMatchObject({ group: "Go to", label: expect.stringContaining("(archived)") });
  chat!.run();
  task!.run();
  expect(props.onOpenChat).toHaveBeenCalledWith("chat1");
  expect(props.onOpenTask).toHaveBeenCalledWith("task1");
});

it("offers Archive this task only for an open, unarchived done or failed task", () => {
  const archive = (props: PaletteInput) => paletteActions(props).find(({ key }) => key === "archive-task");
  const props = input();
  expect(archive(props)).toBeUndefined();
  expect(archive({ ...props, currentTask: props.tasks[0] })).toBeUndefined();

  for (const status of TaskStatusSchema.options) {
    const action = archive({ ...props, currentTask: { id: "current", status, archivedAt: null } });
    if (status === "done" || status === "failed") {
      expect(action).toMatchObject({ group: "This task", label: "Archive this task" });
      action!.run();
      expect(props.onArchive).toHaveBeenLastCalledWith("current");
    } else {
      expect(action).toBeUndefined();
    }
  }
});

it("offers usable skills and always offers Manage skills", () => {
  const props = input();
  const manage = paletteActions(props).find(({ key }) => key === "manage-skills");
  expect(manage).toMatchObject({ group: "Skills", label: "Manage skills" });
  manage!.run();
  expect(props.onManageSkills).toHaveBeenCalledOnce();

  const skills = [
    skill,
    { ...skill, name: "broken", error: "Missing file" },
    { ...skill, name: "disabled", enabled: false },
    { ...skill, name: "untrusted", trusted: false }
  ];
  const entries = paletteActions({ ...props, skills }).filter(({ group }) => group === "Skills");
  expect(entries.map(({ key }) => key).sort()).toEqual(["manage-skills", "skill:global:review"]);
  entries.find(({ key }) => key === "skill:global:review")!.run();
  expect(props.onAddSkill).toHaveBeenCalledWith({ scope: "global", name: "review" });
});

it("opens the model menu and applies a preset through their callbacks", () => {
  const preset: Preset = { id: "preset1", name: "Review", profile: "quick_fix", skills: [], permissionMode: "full_auto" };
  const props = input({ presets: [preset] });
  const actions = paletteActions(props);
  const model = actions.find(({ key }) => key === "change-model");
  expect(model?.label).toBe("Change model");
  model!.run();
  expect(props.onChangeModel).toHaveBeenCalledOnce();

  const apply = actions.find(({ key }) => key === "preset:preset1");
  expect(apply).toMatchObject({ group: "Presets", label: expect.stringContaining("Review") });
  apply!.run();
  expect(props.onApplyPreset).toHaveBeenCalledWith(preset);
});
