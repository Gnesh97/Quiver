import { expect, vi } from "vitest";
import { chooseComposerModel, closePopover, it, openChatWork, popoverFor, trigger } from "./model-fixture";

it("keeps chat and task models separate across restart", async ({ device }) => {
  const { page } = device;
  await chooseComposerModel(page, "Orchestrator", "gpt-6.2-sol");
  await chooseComposerModel(page, "Worker", "gpt-6-luna");
  const box = page.getByRole("textbox", { name: "Chat message" });
  await box.fill("Independent models");
  await box.press("Enter");
  await page.getByText("Finished model check.", { exact: true }).first().waitFor();
  expect(device.calls()[0]).toContain("gpt-6.2-sol");
  await device.restart();
  const reopened = device.page;
  await reopened.getByRole("button", { name: /Independent models/ }).click();
  const models = trigger(reopened, "Models ·");
  await vi.waitFor(async () => expect(await models.getAttribute("aria-label")).toContain("6.2 Sol · High"));
  const menu = await popoverFor(models);
  await menu.getByRole("tab", { name: "Worker", exact: true }).click();
  const worker = menu.getByRole("tabpanel", { name: "Worker", exact: true });
  await worker.getByRole("button", { name: "6 Luna Codex Primary", exact: true, pressed: true }).waitFor();
  await worker.getByRole("group", { name: "Reasoning", exact: true })
    .getByRole("button", { name: "High", exact: true, pressed: true }).waitFor();
  await closePopover(reopened, menu);
  const start = await openChatWork(reopened);
  await start.getByRole("textbox", { name: "Instructions", exact: true }).fill("Use the default worker");
  await start.getByRole("button", { name: "Start task", exact: true }).click();
  await start.waitFor({ state: "detached" });
  await vi.waitFor(() => expect(device.calls()[1]).toContain("gpt-6-luna"), { timeout: 15000 });
});

it("restores a worker preset without leaving Chat", async ({ device }) => {
  const { page } = device;
  const draft = page.getByRole("textbox", { name: "Chat message", exact: true });
  await draft.fill("Keep this draft");
  await draft.press("End");
  await draft.pressSequentially(" /bug-fix");
  await page.getByRole("listbox", { name: "Skills" }).getByRole("option", { name: /^bug-fix/ }).click();
  const skill = page.getByRole("button", { name: "Remove skill bug-fix", exact: true });
  await skill.waitFor();

  const models = trigger(page, "Models ·");
  const menu = await popoverFor(models);
  const worker = menu.getByRole("tabpanel", { name: "Worker", exact: true });
  const workerTab = menu.getByRole("tab", { name: "Worker", exact: true });
  await workerTab.click();
  const button = (name: string, pressed?: boolean) => worker.getByRole("button", { name, exact: true, pressed });
  await button("6 Luna Codex Primary").click();
  await button("6 Luna Codex Primary", true).waitFor();
  await button("Ask").click();
  await button("Save as preset").click();
  await worker.getByRole("textbox", { name: "Preset name" }).fill("Review worker");
  await button("Save").click();
  const apply = button("Apply preset: Review worker");
  await apply.waitFor();
  await button("6.2 Sol Codex Primary").click();
  await button("6.2 Sol Codex Primary", true).waitFor();
  await button("Auto-edit").click();
  await closePopover(page, menu);
  await skill.click();
  await skill.waitFor({ state: "detached" });

  await models.click();
  await workerTab.click();
  await apply.click();
  await button("6 Luna Codex Primary", true).waitFor();
  await button("Ask", true).waitFor();
  await button("Delete preset: Review worker").click();
  await apply.waitFor({ state: "detached" });
  await closePopover(page, menu);
  await draft.waitFor();
  expect((await draft.inputValue()).trim()).toBe("Keep this draft");
  await skill.waitFor();
});

it("keeps model controls usable at 900px and 200% zoom", async ({ device }) => {
  const { app, page } = device;
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    win.setSize(900, 700);
    win.webContents.setZoomFactor(2);
  });
  await page.waitForFunction(() => window.innerWidth <= 450);
  const models = trigger(page, "Models ·");
  await models.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("dialog", { name: "Models", exact: true, includeHidden: true });
  await menu.getByRole("tab", { name: "Worker", exact: true }).click();
  await menu.getByRole("tabpanel", { name: "Worker", exact: true })
    .getByRole("button", { name: "6 Luna Codex Primary", exact: true }).click();
  // Picking a model leaves the menu open, so the effort is chosen without reopening.
  await menu.getByRole("button", { name: "6 Luna Codex Primary", exact: true, pressed: true }).waitFor();
  const reasoning = menu.getByRole("tabpanel", { name: "Worker", exact: true })
    .getByRole("group", { name: "Reasoning", exact: true });
  await reasoning.getByRole("button", { name: "Extra high", exact: true }).click();
  await reasoning.getByRole("button", { name: "Extra high", exact: true, pressed: true }).waitFor();
  expect(await reasoning.getByRole("button", { name: "Max", exact: true }).count()).toBe(0);
  await expect.poll(async () => (await menu.boundingBox())?.y ?? -1).toBeGreaterThanOrEqual(36);
  await closePopover(page, menu);
  await vi.waitFor(async () => expect(await models.evaluate(el => document.activeElement === el)).toBe(true));
  // The picker button and an outside click still close it.
  await models.click();
  await menu.waitFor();
  await models.click();
  await menu.waitFor({ state: "detached" });
  await models.click();
  await menu.waitFor();
  await page.mouse.click(5, 100);
  await menu.waitFor({ state: "detached" });
  await page.getByRole("textbox", { name: "Chat message" }).focus();
  await page.keyboard.type("/bug");
  const skills = page.getByRole("listbox", { name: "Skills", exact: true });
  await skills.waitFor();
  await page.keyboard.press("Escape");
  await skills.waitFor({ state: "hidden" });
  for (const button of [models, page.getByRole("button", { name: "Send", exact: true })]) {
    await button.scrollIntoViewIfNeeded();
    expect(await button.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth + 1)).toBe(true);
  }
});
