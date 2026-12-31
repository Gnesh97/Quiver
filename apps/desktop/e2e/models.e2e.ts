import type { Page } from "playwright-core";
import { expect, vi } from "vitest";
import { chooseComposerModel, closePopover, it, openChatWork, popoverFor, trigger } from "./model-fixture";

async function startChat(page: Page, message: string) {
  const box = page.getByRole("textbox", { name: "Chat message" });
  await box.fill(message);
  await box.press("Enter");
  await page.getByText("Finished model check.", { exact: true }).first().waitFor();
}

async function openWorker(page: Page) {
  const menu = await popoverFor(trigger(page, "Models ·"));
  await menu.getByRole("tab", { name: "Worker", exact: true }).click();
  return menu.getByRole("tabpanel", { name: "Worker", exact: true });
}

it("saves the new worker and effort when both are picked during the first save", async ({ device }) => {
  const { page } = device;
  await chooseComposerModel(page, "Worker", "gpt-6.2-sol");
  await startChat(page, "Change the worker");
  const worker = await openWorker(page);
  const luna = worker.getByRole("button", { name: "6 Luna Codex Primary", exact: true });
  const reasoning = worker.getByRole("group", { name: "Reasoning", exact: true });
  const effort = reasoning.getByRole("button", { name: "Extra high", exact: true });

  // Hold the first PATCH until both clicks finish, even on a fast daemon.
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/chats/*", async route => {
    if (route.request().method() === "PATCH") await pending;
    await route.continue();
  });
  try {
    await luna.click();
    await effort.click();
    expect(await luna.getAttribute("aria-pressed")).toBe("true");
    expect(await effort.getAttribute("aria-pressed")).toBe("true");
    const saved = page.waitForResponse(response => {
      const request = response.request();
      return request.method() === "PATCH" && request.postDataJSON()?.workerSelection?.primary?.reasoningEffort === "xhigh";
    });
    // Send waits for the worker to be saved.
    await page.getByRole("textbox", { name: "Chat message" }).fill("Waits for the worker");
    const send = page.getByRole("button", { name: "Send", exact: true });
    expect(await send.isDisabled()).toBe(true);
    release();
    expect((await saved).ok()).toBe(true);
    await vi.waitFor(async () => expect(await send.isEnabled()).toBe(true));
  } finally {
    release();
  }

  await device.restart();
  const reopened = device.page;
  await reopened.getByRole("button", { name: /Change the worker/ }).click();
  const restored = await openWorker(reopened);
  await restored.getByRole("button", { name: "6 Luna Codex Primary", exact: true, pressed: true }).waitFor();
  await restored.getByRole("group", { name: "Reasoning", exact: true })
    .getByRole("button", { name: "Extra high", exact: true, pressed: true }).waitFor();
});

it("saves a chat preset with quick_fix after selecting deep_debug in Quick task", async ({ device }) => {
  const { page } = device;
  await startChat(page, "Save a chat preset");
  await page.getByRole("button", { name: "Quick task", exact: true }).click();
  const task = await popoverFor(trigger(page, "Task model ·"));
  const profile = task.getByRole("combobox", { name: "Task type" });
  await profile.selectOption("deep_debug");
  expect(await profile.inputValue()).toBe("deep_debug");
  await closePopover(page, task);
  await page.getByRole("button", { name: "Chat", exact: true }).click();

  const worker = await openWorker(page);
  await worker.getByRole("button", { name: "Save as preset", exact: true }).click();
  await worker.getByRole("textbox", { name: "Preset name" }).fill("Chat worker");
  await worker.getByRole("button", { name: "Save", exact: true }).click();
  await worker.getByRole("button", { name: "Apply preset: Chat worker", exact: true }).waitFor();
  await vi.waitFor(async () => {
    const presets = await page.evaluate(() => JSON.parse(localStorage.getItem("quiver.presets.v1") ?? "[]"));
    expect(presets).toContainEqual(expect.objectContaining({ name: "Chat worker", profile: "quick_fix" }));
  });
});

it("keeps chat and task models separate across restart", async ({ device }) => {
  const { page } = device;
  await chooseComposerModel(page, "Orchestrator", "gpt-6.2-sol");
  await chooseComposerModel(page, "Worker", "gpt-6-luna");
  await startChat(page, "Independent models");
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
  // The menu listens for outside clicks only just after it takes focus; an earlier click is lost.
  await vi.waitFor(async () => expect(await menu.evaluate(el => el.contains(document.activeElement))).toBe(true));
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
