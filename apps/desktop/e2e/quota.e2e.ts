import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { expect, vi } from "vitest";
import { chooseComposerModel, chooseModelInForm, closePopover, field, it, popoverFor, trigger } from "./model-fixture";

async function send(page: Page, text: string, name = "Chat message") {
  const input = page.getByRole("textbox", { name });
  await input.fill(text);
  await input.press("Enter");
}

it("dismisses once per account window and switches next turn", async ({ device }) => {
  const { page } = device;
  const reset = Math.floor(Date.now() / 1000) + 3600;
  device.script({ used: 90, reset }, { used: 92, reset }, { used: 95, reset: reset + 18000, hold: true }, {});
  await chooseComposerModel(page, "Orchestrator", "claude-opus-5-6");
  await send(page, "First window");
  const warning = page.getByRole("region", { name: "Quota warning" });
  await warning.getByRole("button", { name: "Dismiss" }).click();
  await warning.waitFor({ state: "detached" });
  await trigger(page, "Send").waitFor();
  await send(page, "Same window");
  await vi.waitFor(() => expect(device.calls()).toHaveLength(2), { timeout: 12000 });
  await trigger(page, "Send").waitFor();
  expect(await warning.count()).toBe(0);
  await send(page, "New window");
  await warning.waitFor();
  await chooseModelInForm(warning.getByRole("button", { name: /^Switch model(?: ·|$)/ }), "claude-haiku-5-5");
  await page.getByText("Applies next turn", { exact: true }).first().waitFor();
  expect(device.calls()).toHaveLength(3);
  expect(device.calls()[2]).toContain("claude-opus-5-6");
  fs.writeFileSync(path.join(device.dir, "release"), "");
  await trigger(page, "Send").waitFor();
  await send(page, "Use the lighter model");
  await vi.waitFor(() => expect(device.calls()[3]).toContain("claude-haiku-5-5"), { timeout: 12000 });
});

it("reopens a paused chat and task and continues each once", async ({ device }) => {
  const { page } = device;
  const card = (window: Page) => window.getByRole("region", { name: "Quota reached" });
  device.script({ limit: true }, { limit: true }, {}, {});
  await chooseComposerModel(page, "Orchestrator", "claude-opus-5-6");
  await send(page, "Paused conversation");
  await card(page).waitFor();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "New quick task" }).click();
  await page.getByRole("menu", { includeHidden: true }).waitFor({ state: "detached" });
  await chooseComposerModel(page, "Task model", "gpt-6.2-sol");
  await send(page, "Paused task", "Task prompt");
  await card(page).waitFor();
  await vi.waitFor(() => expect(device.calls()).toHaveLength(2));
  await device.restart();
  const restored = device.page;
  const sidebar = restored.getByRole("navigation", { name: "Projects and conversations", exact: true });
  for (const [index, title] of ["Paused conversation", "Paused task"].entries()) {
    const row = sidebar.getByRole("button", { name: new RegExp(title) });
    await row.click();
    await card(restored).waitFor();
    expect(await card(restored).count()).toBe(1);
    const resume = card(restored).getByRole("button", { name: "Continue", exact: true });
    expect(await resume.isDisabled()).toBe(true);
    if (index === 0) {
      const accounts = await popoverFor(restored.getByRole("button", { name: /^AI accounts:/ }));
      await accounts.getByRole("button", { name: "Reset limit for Codex Primary", exact: true }).click();
      await closePopover(restored, accounts);
    }
    const choose = card(restored).getByRole("button", { name: /^Choose model(?: ·|$)/ });
    await chooseModelInForm(choose, "gpt-6-luna", true);
    const editor = await popoverFor(choose);
    await field(editor, "Effort").selectOption("low");
    await editor.getByRole("button", { name: "Apply", exact: true }).click();
    await editor.waitFor({ state: "detached" });
    expect(device.calls()).toHaveLength(index + 2);
    await resume.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
    await card(restored).waitFor({ state: "detached" });
    await vi.waitFor(() => expect(device.calls()).toHaveLength(index + 3), { timeout: 15000 });
    expect(device.calls()[index + 2]).toContain("gpt-6-luna");
    expect(device.calls()[index + 2]?.join(" ")).toContain("low");
    expect(await row.count()).toBe(1);
  }
});
