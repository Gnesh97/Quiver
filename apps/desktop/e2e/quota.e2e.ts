import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { expect, vi } from "vitest";
import { choose, field, it, trigger } from "./model-fixture";

async function send(page: Page, text: string, name = "Chat message") {
  const input = page.getByRole("textbox", { name });
  await input.fill(text);
  await input.press("Enter");
}

it("dismisses once per account window and switches next turn", async ({ device }) => {
  const { page } = device;
  const reset = Math.floor(Date.now() / 1000) + 3600;
  device.script({ used: 90, reset }, { used: 92, reset }, { used: 95, reset: reset + 18000, hold: true }, {});
  await choose(page, "Chat model", "claude-opus-5-6");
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
  await choose(page, "Switch model", "claude-haiku-5-5");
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
  await choose(page, "Chat model", "claude-opus-5-6");
  await send(page, "Paused conversation");
  await card(page).waitFor();
  await trigger(page, "New").first().click();
  await page.getByRole("menuitem", { name: "New quick task" }).click();
  await choose(page, "Task model", "gpt-6.2-sol", true);
  await send(page, "Paused task", "Task prompt");
  await card(page).waitFor();
  expect(device.calls()).toHaveLength(2);
  await device.restart();
  const restored = device.page;
  for (const [index, title] of ["Paused conversation", "Paused task"].entries()) {
    await restored.getByRole("navigation").getByRole("button", { name: new RegExp(title) }).click();
    await card(restored).waitFor();
    expect(await card(restored).count()).toBe(1);
    const resume = card(restored).getByRole("button", { name: "Continue", exact: true });
    expect(await resume.isDisabled()).toBe(true);
    if (index === 0) {
      await restored.getByRole("button", { name: /^AI accounts/ }).click();
      await restored.getByRole("button", { name: "Reset limit for Codex Primary" }).click();
      await restored.keyboard.press("Escape");
    }
    await choose(restored, "Choose model", "gpt-6-luna", true);
    await trigger(restored, "Choose model").click();
    await field(restored, "Effort").selectOption("low");
    await trigger(restored, "Apply").click();
    expect(device.calls()).toHaveLength(index + 2);
    await resume.evaluate(button => { button.click(); button.click(); });
    await card(restored).waitFor({ state: "detached" });
    await vi.waitFor(() => expect(device.calls()).toHaveLength(index + 3), { timeout: 15000 });
    expect(device.calls()[index + 2]).toContain("gpt-6-luna");
    expect(device.calls()[index + 2]?.join(" ")).toContain("low");
    expect(await restored.getByRole("navigation").getByRole("button", { name: new RegExp(title) }).count()).toBe(1);
  }
});
