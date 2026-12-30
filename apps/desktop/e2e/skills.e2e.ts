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
  await page.getByRole("tab", { name: /^Skills/ }).click();
  await button("Refresh").click();

  const choose = button("Choose what to do with notes-08");
  await choose.scrollIntoViewIfNeeded();
  const scroller = page.getByRole("tabpanel", { name: /^Skills/, includeHidden: true });
  const top = () => scroller.evaluate((element) => element.scrollTop);
  // A mark on the row's own node: it is gone if the list was taken down and built again.
  await choose.evaluate((element) => { element.closest("ul")!.dataset.kept = "yes"; });
  const before = await top();
  await choose.click();
  await page.getByRole("menuitem", { name: /^Move to Quiver/ }).click();
  const move = page.getByRole("dialog", { name: "Move notes-08 to Quiver" });
  await move.getByRole("button", { name: "Move to Quiver" }).click();
  await button("Undo move of notes-08").waitFor();
  await move.waitFor({ state: "detached" });

  expect(Math.abs((await top()) - before)).toBeLessThan(2);
  expect(await page.locator("ul[data-kept]").count()).toBe(1);
  await vi.waitFor(async () => expect(await button("Undo move of notes-08").isVisible()).toBe(true));
});
