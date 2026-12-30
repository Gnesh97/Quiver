import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright-core";
import { expect, vi } from "vitest";
import { closePopover, fixtureModels, it, openChatWork, popoverFor, trigger } from "./model-fixture";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function shot(page: Page, name: string) {
  const directory = process.env.UI_SHOTS;
  if (directory) {
    await mkdir(directory, { recursive: true });
    await page.screenshot({ path: path.join(directory, name + ".png"), animations: "disabled" });
  }
}

it("opens one composer menu at a time and offers direct model and effort choices", async ({ device }) => {
  const { page } = device;
  const models = trigger(page, "Models ·");
  const picker = page.getByRole("dialog", { name: "Models", exact: true, includeHidden: true });
  const tabs = picker.getByRole("tablist", { name: "Models", exact: true });
  const checkPosition = async () => {
    const top = await picker.evaluate(async (popover) => {
      await Promise.all(popover.getAnimations().map(animation => animation.finished));
      return popover.getBoundingClientRect().top;
    });
    expect(top).toBeGreaterThanOrEqual(36);
  };
  const checkTabs = async () => {
    await tabs.getByRole("tab", { name: "Orchestrator", exact: true, selected: true }).waitFor();
    await tabs.getByRole("tab", { name: "Worker", exact: true, selected: false }).waitFor();
    await checkPosition();
  };

  await models.click();
  await checkTabs();
  const orchestrator = picker.getByRole("tabpanel", { name: "Orchestrator", exact: true });
  await orchestrator.getByRole("button", { name: "Auto", exact: true, pressed: true }).waitFor();
  expect(await orchestrator.getByRole("combobox").count()).toBe(0);
  expect(await orchestrator.getByRole("button", { name: "Apply", exact: true }).count()).toBe(0);
  const rows = orchestrator.getByRole("button").filter({ has: page.getByText(/^(Codex|Claude) Primary$/) });
  const catalog = fixtureModels();
  await vi.waitFor(async () => {
    expect(await rows.count()).toBe(catalog.length);
    for (const { model } of catalog) {
      expect(await rows.filter({ has: page.getByText(model, { exact: true }) }).count()).toBe(1);
    }
  });
  const families = orchestrator.getByRole("group", { name: "Model family", exact: true });
  await families.getByRole("button", { name: "Claude", exact: true }).click();
  await vi.waitFor(async () => expect(await rows.count()).toBe(catalog.filter(({ model }) => model.startsWith("claude-")).length));
  await families.getByRole("button", { name: "All", exact: true }).click();
  const pinned = orchestrator.getByRole("button", { name: "gpt-6.2-sol Codex Primary", exact: true });
  await pinned.click();
  await picker.waitFor({ state: "detached" });
  await models.click();
  await pinned.and(orchestrator.getByRole("button", { pressed: true })).waitFor();
  const reasoning = orchestrator.getByRole("group", { name: "Reasoning", exact: true });
  for (const name of ["Low", "Medium", "High"]) {
    await reasoning.getByRole("button", { name, exact: true }).waitFor();
  }
  await reasoning.getByRole("button", { name: "High", exact: true }).click();
  await reasoning.getByRole("button", { name: "High", exact: true, pressed: true }).waitFor();
  await shot(page, "model-menu");

  const expanded = page.getByRole("button", { expanded: true }).and(
    page.getByRole("button", { name: /^(Models ·|Project:|Branch:)/ })
  );
  let previous = picker;
  for (const [label, name] of [["Project:", "Projects"], ["Branch:", "Branches"]] as const) {
    const next = trigger(page, label);
    await next.click();
    await vi.waitFor(async () => {
      expect(await next.getAttribute("aria-expanded")).toBe("true");
      expect(await expanded.count()).toBe(1);
    });
    await previous.waitFor({ state: "detached" });
    previous = page.getByRole("dialog", { name, exact: true, includeHidden: true });
    await previous.waitFor();
  }
  await closePopover(page, previous);

  device.script({ hold: true });
  const message = page.getByRole("textbox", { name: "Chat message", exact: true });
  await message.fill("Check the model controls while chatting");
  await message.press("Enter");
  const stop = button(page, "Stop");
  await stop.waitFor();
  await vi.waitFor(() => expect(device.calls()).toHaveLength(1), { timeout: 12000 });
  await models.click();
  await checkTabs();
  await tabs.getByRole("tab", { name: "Worker", exact: true }).click();
  const worker = picker.getByRole("tabpanel", { name: "Worker", exact: true });
  const folder = worker.getByRole("switch", { name: "Separate work folder", exact: true, checked: true });
  await folder.waitFor();
  expect(await folder.isDisabled()).toBe(true);
  await checkPosition();
  expect(await stop.isVisible()).toBe(true);
  await shot(page, "worker-tab");
  await closePopover(page, picker);
});

it("opens the command palette and moves Skills into Settings", async ({ device }) => {
  const { page } = device;
  await trigger(page, "Models ·").waitFor();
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

  const sidebar = page.getByRole("navigation", { name: "Projects and conversations" });
  expect(await sidebar.getByRole("button", { name: "Skills", exact: true }).count()).toBe(0);
  await button(page, "Settings").click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  const skills = settings.getByRole("tab", { name: "Skills", exact: true });
  await skills.click();
  const tabs = await settings.getByRole("tab").allInnerTexts();
  const index = tabs.indexOf("Skills");
  expect(tabs.slice(index - 1, index + 2)).toEqual(["Notes", "Skills", "Usage & routing"]);
  await vi.waitFor(async () => {
    expect(await settings.getByRole("heading", { name: "Skills", exact: true }).count()).toBe(1);
    expect(await settings.getByRole("heading", { name: "Skills", exact: true, level: 2 }).isVisible()).toBe(true);
  });
  const controls = settings.getByRole("group", { name: "Skill controls", exact: true });
  await controls.getByRole("group", { name: "Show", exact: true }).getByRole("button", { pressed: true }).waitFor();
  await controls.getByRole("button", { name: "Refresh", exact: true }).waitFor();
  await controls.getByRole("button", { name: "Add skill", exact: true }).waitFor();
  const skillSearch = settings.getByRole("searchbox", { name: "Search skills", exact: true });
  await skillSearch.fill("bug-fix");
  const listed = settings.getByRole("region", { name: "Skill list" }).getByRole("listitem");
  await vi.waitFor(async () => expect(await listed.count()).toBe(1));
  await skillSearch.fill("");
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
  await expect.poll(async () => (await avatar.boundingBox())?.width, { timeout: 10000 }).toBe(116);
  await shot(page, "empty-chat");

  const message = page.getByRole("textbox", { name: "Chat message" });
  await message.fill("Check the project");
  await message.press("Enter");
  await page.getByText("Finished model check.", { exact: true }).waitFor();

  await button(page, "Settings").click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true, includeHidden: true });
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
  const idleTeam = await popoverFor(header.getByRole("button", { name: /Igor · Idle/ }));
  await idleTeam.locator("p").and(idleTeam.getByText("Lead orchestrator", { exact: true })).waitFor();
  await closePopover(page, idleTeam);

  const task = "Add a short note to the README";
  device.script({ hold: true });
  const start = await openChatWork(page);
  await start.getByRole("textbox", { name: "Instructions", exact: true }).fill(task);
  await start.getByRole("button", { name: "Start task", exact: true }).click();
  await start.waitFor({ state: "detached" });
  await vi.waitFor(() => expect(device.calls().some(args => args.at(-1)?.includes(task))).toBe(true), {
    timeout: 12000
  });
  await checkIgor(false);
  const team = await popoverFor(header.getByRole("button", { name: /1 working/ }));
  await page.getByRole("dialog", { name: "Models", exact: true, includeHidden: true }).waitFor({ state: "detached" });
  await team.getByRole("button").filter({ hasText: task }).getByText("CX", { exact: true }).waitFor();
  await shot(page, "team-card-open");
  await closePopover(page, team);
  const changes = page.getByRole("complementary", { name: "Changes" });
  if (!await changes.isVisible()) await button(page, "Changes").click();
  await changes.waitFor();
  await shot(page, "changes-open");
  expect(await peak.evaluate(stop => stop())).toBe(1);
});
