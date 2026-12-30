import type { Page } from "playwright-core";
import { expect, vi } from "vitest";
import { choose, field, it, trigger } from "./model-fixture";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const input = (page: Page, name: string) => page.getByRole("textbox", { name, exact: true });

it("overrides one task, one spec and one note", async ({ device }) => {
  const { page } = device;
  const chat = "Check which models are selected";
  const task = "Add an isolated task override";
  const note = "Add a note with a different model";
  const spec = "Plan a feature with an isolated spec override";
  const waitForCall = async (find: (args: string[]) => boolean) => {
    let call: string[] | undefined;
    await vi.waitFor(() => {
      call = device.calls().find(find);
      expect(call).toBeDefined();
    }, { timeout: 12000 });
    return call!;
  };

  await choose(page, "Chat model", "claude-opus-5-6");
  await trigger(page, "Worker").click();
  await choose(page, "Default task model", "gpt-5.6-luna");
  await page.keyboard.press("Escape");
  await input(page, "Chat message").fill(chat);
  await button(page, "Send").click();
  const lead = await waitForCall(args => args.at(-1)?.includes(chat) ?? false);
  expect(lead).toEqual(expect.arrayContaining(["--model", "claude-opus-5-6"]));
  await page.getByText("Finished model check.", { exact: true }).waitFor();

  device.script({ hold: true });
  await trigger(page, "Worker").click();
  await button(page, "Start from chat").click();
  const taskPicker = trigger(page, "Task model");
  expect(await taskPicker.getAttribute("aria-label")).toContain("gpt-5.6-luna");
  await taskPicker.click();
  await field(page, "Selection").selectOption("auto");
  await page.keyboard.press("Escape");
  await vi.waitFor(async () => expect(await taskPicker.evaluate(element => element === document.activeElement)).toBe(true));
  expect(await taskPicker.getAttribute("aria-label")).toContain("gpt-5.6-luna");
  await taskPicker.click();
  await field(page, "Model").selectOption("gpt-6.2-sol");
  await field(page, "Effort").selectOption("max");
  await field(page, "Model").selectOption("gpt-6-luna");
  expect(await field(page, "Effort").inputValue()).toBe("");
  expect(await field(page, "Effort").getByRole("option", { name: "Max", exact: true }).count()).toBe(0);
  expect(await button(page, "Apply").isDisabled()).toBe(true);
  await field(page, "Effort").selectOption("xhigh");
  await button(page, "Apply").click();
  await input(page, "Instructions").fill(task);
  await button(page, "Start task").click();
  const original = await waitForCall(args => args.at(-1)?.includes(task) ?? false);
  expect(original).toEqual(expect.arrayContaining(["-m", "gpt-6-luna", 'model_reasoning_effort="xhigh"']));

  const sidebar = page.getByRole("navigation", { name: "Projects and conversations" });
  await sidebar.getByTitle(task, { exact: true }).click();
  await button(page, "Quick task").click();
  expect(await trigger(page, "Note model").getAttribute("aria-label")).toContain("gpt-6-luna");
  await choose(page, "Note model", "claude-haiku-5-5");
  await input(page, "Note for the agent").fill(note);
  await button(page, "Guide").click();
  const resumed = await waitForCall(args => args.at(-1)?.includes(note) ?? false);
  expect(resumed).toEqual(expect.arrayContaining(["--model", "claude-haiku-5-5", "--effort", "high"]));

  await button(page, "Feature specs").click();
  expect(await trigger(page, "Spec model").getAttribute("aria-label")).toBe("Spec model · Auto");
  await choose(page, "Spec model", "gpt-6.2-sol");
  await page.getByText("The same model is selected for drafting, review, and running the tasks.", { exact: true }).waitFor();
  await input(page, "Spec request").fill(spec);
  await button(page, "Create spec").click();
  await button(page, "Approve and start").waitFor();
  const passes = device.calls().filter(args => args.at(-1)?.includes(spec));
  expect(passes).toHaveLength(2);
  for (const pass of passes) expect(pass).toEqual(expect.arrayContaining(["-m", "gpt-6.2-sol", 'model_reasoning_effort="high"']));
  await button(page, "Approve and start").click();
  const child = await waitForCall(args => {
    const prompt = args.at(-1);
    return Boolean(prompt?.includes("Build note") && !prompt.includes(spec));
  });
  expect(child).toEqual(expect.arrayContaining(["-m", "gpt-6.2-sol", 'model_reasoning_effort="high"']));

  await sidebar.getByTitle(chat, { exact: true }).click();
  expect(await trigger(page, "Chat model").getAttribute("aria-label")).toContain("claude-opus-5-6");
  await trigger(page, "Worker").click();
  expect(await trigger(page, "Default task model").getAttribute("aria-label")).toContain("gpt-5.6-luna");
});
