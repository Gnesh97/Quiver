import { expect, vi } from "vitest";
import { choose, field, it, trigger } from "./model-fixture";

it("keeps chat and task models separate across restart", async ({ device }) => {
  const { page } = device;
  await choose(page, "Chat model", "gpt-6.2-sol", true);
  await trigger(page, "Options").click();
  await choose(page, "Default task model", "gpt-6-luna", true);
  await page.keyboard.press("Escape");
  const box = page.getByRole("textbox", { name: "Chat message" });
  await box.fill("Independent models");
  await box.press("Enter");
  await page.getByText("Finished model check.", { exact: true }).first().waitFor();
  expect(device.calls()[0]).toContain("gpt-6.2-sol");
  await device.restart();
  const reopened = device.page;
  await reopened.getByRole("button", { name: /Independent models/ }).click();
  await trigger(reopened, "Chat model").click();
  expect(await field(reopened, "Model").inputValue()).toBe("gpt-6.2-sol");
  expect(await field(reopened, "Backup Model").inputValue()).toBe("claude-haiku-5-5");
  await reopened.keyboard.press("Escape");
  await trigger(reopened, "Options").click();
  await trigger(reopened, "Default task model").click();
  expect(await field(reopened, "Model").inputValue()).toBe("gpt-6-luna");
  expect(await field(reopened, "Backup Model").inputValue()).toBe("claude-haiku-5-5");
  await reopened.keyboard.press("Escape");
  await trigger(reopened, "Start from chat").click();
  await reopened.getByRole("textbox", { name: "Instructions" }).fill("Use the default worker");
  await trigger(reopened, "Start task").click();
  await vi.waitFor(() => expect(device.calls()[1]).toContain("gpt-6-luna"), { timeout: 15000 });
});

it("keeps model controls usable at 900px and 200% zoom", async ({ device }) => {
  const { app, page } = device;
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    win.setSize(900, 700);
    win.webContents.setZoomFactor(2);
  });
  await page.waitForFunction(() => window.innerWidth <= 450);
  await trigger(page, "Options").click();
  const picker = trigger(page, "Default task model");
  await picker.focus();
  await page.keyboard.press("Enter");
  await field(page, "Selection").selectOption("pinned");
  await field(page, "Account").selectOption("codex-primary");
  await field(page, "Model").selectOption("gpt-6-luna");
  expect(await field(page, "Effort").locator('option[value="max"]').count()).toBe(0);
  await page.keyboard.press("Escape");
  await vi.waitFor(async () => expect(await picker.evaluate(el => document.activeElement === el)).toBe(true));
  await page.keyboard.press("Escape");
  await page.getByRole("textbox", { name: "Chat message" }).focus();
  await page.keyboard.type("/bug");
  await page.getByRole("listbox").first().waitFor();
  await page.keyboard.press("Escape");
  for (const name of ["Chat model", "Options", "Send"]) {
    const button = trigger(page, name);
    await button.scrollIntoViewIfNeeded();
    expect(await button.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth + 1)).toBe(true);
  }
});
