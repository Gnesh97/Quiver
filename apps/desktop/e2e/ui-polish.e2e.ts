import path from "node:path";
import type { Page } from "playwright-core";
import { expect, vi } from "vitest";
import { fixtureModels, it, trigger } from "./model-fixture";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function shot(page: Page, name: string) {
  const directory = process.env.UI_SHOTS;
  if (directory) {
    await page.screenshot({ path: path.join(directory, name + ".png"), animations: "disabled" });
  }
}

it("opens one composer menu at a time and offers direct model and effort choices", async ({ device }) => {
  const { page } = device;
  const menus = ["Chat model", "Worker", "Project:", "Branch:"].map(label => trigger(page, label));
  const expanded = page.getByRole("button", { expanded: true }).and(
    page.getByRole("button", { name: /^(Chat model|Worker|Project:|Branch:)/ })
  );
  for (const menu of menus) {
    await menu.click();
    await vi.waitFor(async () => {
      expect(await menu.getAttribute("aria-expanded")).toBe("true");
      expect(await expanded.count()).toBe(1);
    });
    if (menu === menus[0]) {
      const picker = page.getByRole("dialog").filter({ has: button(page, "Auto") });
      await picker.waitFor();
      expect(await picker.getByRole("button", { name: "Auto", exact: true }).count()).toBe(1);
      expect(await picker.getByRole("combobox").count()).toBe(0);
      expect(await picker.getByRole("button", { name: "Apply", exact: true }).count()).toBe(0);
      const models = fixtureModels();
      const rows = picker.getByRole("button").filter({ has: page.getByText(/^(Codex|Claude) Primary$/) });
      await vi.waitFor(async () => {
        expect(await rows.count()).toBe(models.length);
        for (const { model } of models) {
          expect(await rows.filter({ has: page.getByText(model, { exact: true }) }).count()).toBe(1);
        }
      });
      for (const name of ["Low", "Medium", "High"]) {
        await picker.getByRole("button", { name, exact: true }).first().waitFor();
      }
      await shot(page, "model-menu");
    }
  }
  await page.keyboard.press("Escape");
  await expanded.waitFor({ state: "hidden" });
});

it("opens the command palette and moves Skills into Settings", async ({ device }) => {
  const { page } = device;
  await trigger(page, "Chat model").waitFor();
  const search = button(page, "Search or jump");
  expect(await page.getByRole("button", { name: "Search or jump...", exact: true }).count()).toBe(0);
  expect((await search.innerText()).trim()).toBe("");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await search.click();
  await palette.waitFor();
  await page.keyboard.press("Escape");
  await palette.waitFor({ state: "hidden" });
  await page.keyboard.press("Control+k");
  await palette.waitFor();
  await page.keyboard.press("Escape");
  await palette.waitFor({ state: "hidden" });

  expect(await page.locator("nav").getByRole("button", { name: "Skills", exact: true }).count()).toBe(0);
  await button(page, "Settings").click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  const skills = settings.getByRole("tab", { name: "Skills", exact: true });
  await skills.click();
  const tabs = await settings.getByRole("tab").allInnerTexts();
  const index = tabs.indexOf("Skills");
  expect(tabs.slice(index - 1, index + 2)).toEqual(["Notes", "Skills", "Usage & routing"]);
  await shot(page, "settings-skills");
});

it("moves Igor live and opens the team card with a running worker", async ({ device }) => {
  const { page } = device;
  const avatar = page.locator("[data-igor-state]");
  const dock = page.locator("nav").getByRole("region", { name: "Igor status", includeHidden: true });
  const header = page.locator("main header");
  const checkIgor = async (sidebar: boolean) => {
    await vi.waitFor(async () => {
      expect(await dock.count()).toBe(sidebar ? 1 : 0);
      expect(await avatar.count()).toBe(1);
    });
  };

  await avatar.waitFor();
  const peak = await page.evaluateHandle(() => {
    const count = () => document.querySelectorAll("[data-igor-state]").length;
    let maximum = count();
    const observer = new MutationObserver(() => {
      maximum = Math.max(maximum, count());
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-igor-state"] });
    return () => {
      observer.disconnect();
      return maximum;
    };
  });
  await checkIgor(false);
  await expect.poll(async () => (await avatar.boundingBox())?.width).toBe(116);
  await shot(page, "empty-chat");

  const message = page.getByRole("textbox", { name: "Chat message" });
  await message.fill("Check the project");
  await message.press("Enter");
  await page.getByText("Finished model check.", { exact: true }).waitFor();

  await button(page, "Settings").click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Appearance", exact: true }).click();
  await button(page, "Sidebar dock").click();
  await checkIgor(true);
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });
  await dock.waitFor();
  await shot(page, "sidebar-igor");

  await button(page, "Settings").click();
  await settings.getByRole("tab", { name: "Appearance", exact: true }).click();
  await button(page, "Team card").click();
  await checkIgor(false);
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });
  const team = page.getByRole("dialog").filter({ has: avatar });
  await header.getByRole("button", { name: /Igor · Idle/ }).click();
  await team.getByText("Lead orchestrator · isolated worktrees", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await team.waitFor({ state: "hidden" });

  const task = "Add a short note to the README";
  device.script({ hold: true });
  await trigger(page, "Worker").click();
  await button(page, "Start from chat").click();
  await page.getByRole("textbox", { name: "Instructions" }).fill(task);
  await button(page, "Start task").click();
  await vi.waitFor(() => expect(device.calls().some(args => args.at(-1)?.includes(task))).toBe(true), {
    timeout: 12000
  });
  await checkIgor(false);
  await header.getByRole("button", { name: /1 working/ }).click();
  await team.getByRole("button").filter({ hasText: task }).getByText("CX", { exact: true }).waitFor();
  await shot(page, "team-card-open");
  await page.keyboard.press("Escape");
  await team.waitFor({ state: "hidden" });
  const changes = page.getByRole("complementary", { name: "Changes" });
  if (!await changes.isVisible()) await button(page, "Changes").click();
  await changes.waitFor();
  await shot(page, "changes-open");
  expect(await peak.evaluate(stop => stop())).toBe(1);
});
