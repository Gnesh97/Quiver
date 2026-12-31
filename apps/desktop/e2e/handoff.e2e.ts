import fs from "node:fs";
import path from "node:path";
import { expect, vi } from "vitest";
import { chooseComposerModel, it } from "./model-fixture";

function writeSkill(root: string, name: string) {
  const dir = path.join(root, "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Local notes for ${name}.\n---\n\nRead these notes before changing files.\n`);
}

it("hands off once with chosen skills and a fresh catalog", async ({ device }) => {
  const { page } = device;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  writeSkill(path.join(device.dir, "codex"), "codex-notes");
  writeSkill(path.join(device.dir, "home", ".claude"), "claude-notes");
  await button("Settings").click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true, includeHidden: true });
  await settings.getByRole("tab", { name: /^Skills/ }).click();
  const controls = settings.getByRole("group", { name: "Skill controls", exact: true });
  await controls.getByRole("button", { name: "Refresh", exact: true }).click();
  const menu = page.getByRole("menu", { includeHidden: true });
  for (const skill of ["codex-notes", "claude-notes"]) {
    await button(`Choose what to do with ${skill}`).click();
    await menu.getByRole("menuitem", { name: /^Keep where it is/ }).click();
    await menu.waitFor({ state: "detached" });
    await button(`Change what to do with ${skill}`).waitFor();
  }

  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "detached" });
  await button("New").click();
  await menu.getByRole("menuitem", { name: "New quick task", exact: true }).click();
  await menu.waitFor({ state: "detached" });
  await chooseComposerModel(page, "Task model", "gpt-6.2-sol");

  const task = "Update the README after reaching an account limit";
  const box = page.getByRole("textbox", { name: "Task prompt", exact: true });
  await box.fill(task);
  await box.press("End");
  await box.pressSequentially(" /bug-fix");
  await page.getByRole("listbox", { name: "Skills" }).getByRole("option", { name: /^bug-fix/ }).click();
  await page.getByRole("list", { name: "Chosen skills" }).getByText("bug-fix", { exact: true }).waitFor();

  // Seed the backup that this composer cannot set so the real daemon can exercise the handoff.
  await page.route("**/api/tasks", async route => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    const body = request.postDataJSON();
    if (body.prompt !== task) return route.fallback();
    await route.continue({ postData: {
      ...body,
      selection: { ...body.selection, fallback: { accountId: "claude-primary", model: "claude-haiku-5-5", reasoningEffort: "low" } }
    } });
  });
  device.script({ limit: true }, {});
  await button("Run").click();
  const history = page.getByRole("region", { name: "Activity log" });
  await history.getByText("Added skill: bug-fix", { exact: true }).waitFor();
  const handoff = history.getByText("Codex Primary reached its limit. Claude Primary is continuing with Claude Haiku 5.5.", { exact: true });
  await handoff.waitFor();
  await history.getByText("Finished model check.", { exact: true }).waitFor();
  expect(await handoff.count()).toBe(1);
  expect(await page.getByRole("region", { name: "Quota reached", exact: true }).count()).toBe(0);

  // The verification gate may already have launched a separate read-only review.
  const workers = () => device.calls().filter(args => args.includes("workspace-write") || args.includes("acceptEdits"));
  const calls = workers();
  expect(calls).toHaveLength(2);
  const [source, backup] = calls as [string[], string[]];
  expect(source).toEqual(expect.arrayContaining(["-m", "gpt-6.2-sol", 'model_reasoning_effort="high"']));
  expect(backup).toEqual(expect.arrayContaining(["--model", "claude-haiku-5-5", "--effort", "low"]));
  const sourcePrompt = source.at(-1);
  const backupPrompt = backup.at(-1);
  for (const prompt of [sourcePrompt, backupPrompt]) {
    expect(prompt).toContain("Before editing any code, make the failure happen on demand.");
  }
  // Quiver offers the other CLI's kept skill because each CLI already loads its own.
  expect(sourcePrompt).toContain("- claude-notes:");
  expect(sourcePrompt).not.toContain("- codex-notes:");
  expect(backupPrompt).toContain("- codex-notes:");
  expect(backupPrompt).not.toContain("- claude-notes:");
  expect(backupPrompt).toContain("partial.txt");

  const changes = button("Changes");
  if (await changes.getAttribute("aria-pressed") !== "true") await changes.click();
  const diff = page.getByRole("tabpanel", { name: "Diff", exact: true });
  await diff.getByText("2 files changed", { exact: true }).waitFor();
  await vi.waitFor(async () => {
    const text = await diff.getByLabel("Read-only unified diff").innerText();
    expect(text).toContain("Saved before the limit.");
    expect(text).toContain("Model test note.");
  });
  expect(workers()).toHaveLength(2);
});
