import fs from "node:fs";
import path from "node:path";
import { expect, vi } from "vitest";
import { it } from "./model-fixture";

function writeSkill(root: string, name: string) {
  const dir = path.join(root, "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Local notes for ${name}.\n---\n\nRead these notes first.\n`);
}

it("keeps the place in the list when a found skill moves to Quiver", async ({ device }) => {
  const { page } = device;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const claude = path.join(device.dir, "home", ".claude");
  for (let at = 1; at <= 16; at++) writeSkill(claude, `notes-${String(at).padStart(2, "0")}`);
  await button("Settings").click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("tab", { name: /^Skills/ }).click();
  const scroller = settings.getByRole("tabpanel", { name: /^Skills/ });
  await scroller.getByRole("group", { name: "Skill controls", exact: true })
    .getByRole("button", { name: "Refresh", exact: true }).click();

  const choose = scroller.getByRole("button", { name: "Choose what to do with notes-08", exact: true });
  await choose.scrollIntoViewIfNeeded();
  const top = () => scroller.evaluate((element) => element.scrollTop);
  // A mark on the row's own node: it is gone if the list was taken down and built again.
  await choose.evaluate((element) => { element.closest("ul")!.dataset.kept = "yes"; });
  const before = await top();
  await choose.click();
  const menu = page.getByRole("menu", { includeHidden: true });
  await menu.getByRole("menuitem", { name: /^Move to Quiver/ }).click();
  await menu.waitFor({ state: "detached" });
  const move = page.getByRole("dialog", { name: "Move notes-08 to Quiver", exact: true, includeHidden: true });
  await move.getByRole("button", { name: "Move to Quiver" }).click();
  await move.waitFor({ state: "detached" });
  await button("Undo move of notes-08").waitFor();

  expect(Math.abs((await top()) - before)).toBeLessThan(2);
  expect(await page.locator("ul[data-kept]").count()).toBe(1);
  await vi.waitFor(async () => expect(await button("Undo move of notes-08").isVisible()).toBe(true));
});

it("does not fade Settings in again when the mouse follows the keyboard", async ({ device }) => {
  const { page } = device;
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("tab", { name: /^Skills/ }).click();
  await settings.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
  await page.evaluate(() => document.addEventListener("animationstart",
    (event) => { if (/^q-(dialog|overlay)-in$/.test(event.animationName)) document.body.dataset.replayed = event.animationName; }));

  await page.keyboard.press("Shift");
  await settings.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

  expect(await page.locator("body[data-replayed]").count()).toBe(0);
});
