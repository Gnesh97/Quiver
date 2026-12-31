import type { Page } from "playwright-core";
import { expect, vi } from "vitest";
import { chooseComposerModel, chooseModelInForm, closePopover, field, it, openChatWork, popoverFor, trigger } from "./model-fixture";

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

  await chooseComposerModel(page, "Orchestrator", "claude-opus-5-6");
  await chooseComposerModel(page, "Worker", "gpt-5.6-luna");
  await input(page, "Chat message").fill(chat);
  await button(page, "Send").click();
  const lead = await waitForCall(args => args.at(-1)?.includes(chat) ?? false);
  expect(lead).toEqual(expect.arrayContaining(["--model", "claude-opus-5-6"]));
  await page.getByText("Finished model check.", { exact: true }).waitFor();

  device.script({ hold: true });
  const start = await openChatWork(page);
  const taskPicker = start.getByRole("button", { name: /^Task model ·/ });
  expect(await taskPicker.getAttribute("aria-label")).toContain("5.6 Luna");
  let editor = await popoverFor(taskPicker);
  await field(editor, "Selection").selectOption("auto");
  await closePopover(page, editor);
  await vi.waitFor(async () => expect(await taskPicker.evaluate(element => element === document.activeElement)).toBe(true));
  expect(await taskPicker.getAttribute("aria-label")).toContain("5.6 Luna");
  editor = await popoverFor(taskPicker);
  const model = field(editor, "Model");
  await model.selectOption("gpt-6.2-sol");
  expect(await model.getByRole("option", { name: "6.2 Sol", exact: true }).getAttribute("value")).toBe("gpt-6.2-sol");
  await field(editor, "Effort").selectOption("max");
  await model.selectOption("gpt-6-luna");
  expect(await field(editor, "Effort").inputValue()).toBe("");
  expect(await field(editor, "Effort").getByRole("option", { name: "Max", exact: true }).count()).toBe(0);
  const apply = editor.getByRole("button", { name: "Apply", exact: true });
  expect(await apply.isDisabled()).toBe(true);
  await field(editor, "Effort").selectOption("xhigh");
  await apply.click();
  await editor.waitFor({ state: "detached" });
  await start.getByRole("textbox", { name: "Instructions", exact: true }).fill(task);
  await start.getByRole("button", { name: "Start task", exact: true }).click();
  await start.waitFor({ state: "detached" });
  const original = await waitForCall(args => args.at(-1)?.includes(task) ?? false);
  expect(original).toEqual(expect.arrayContaining(["-m", "gpt-6-luna", 'model_reasoning_effort="xhigh"']));

  const sidebar = page.getByRole("navigation", { name: "Projects and conversations" });
  await sidebar.getByTitle(task, { exact: true }).click();
  await button(page, "Quick task").click();
  await vi.waitFor(async () => expect(await trigger(page, "Note model ·").getAttribute("aria-label")).toContain("6 Luna"));
  await chooseComposerModel(page, "Note model", "claude-haiku-5-5");
  await page.getByPlaceholder("Steer this worker...", { exact: true }).waitFor();
  await input(page, "Note for the agent").fill(note);
  await button(page, "Send").click();
  await page.getByText(`Steered: "${note}"`, { exact: true }).waitFor();
  const resumed = await waitForCall(args => args.at(-1)?.includes(note) ?? false);
  expect(resumed).toEqual(expect.arrayContaining(["--model", "claude-haiku-5-5", "--effort", "high"]));

  await button(page, "Feature specs").click();
  const specPicker = trigger(page, "Spec model ·");
  expect(await specPicker.getAttribute("aria-label")).toBe("Spec model · Auto");
  await chooseModelInForm(specPicker, "gpt-6.2-sol");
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
  const models = trigger(page, "Models ·");
  await vi.waitFor(async () => expect(await models.getAttribute("aria-label")).toContain("Claude Opus 5.6"));
  const menu = await popoverFor(models);
  await menu.getByRole("tab", { name: "Worker", exact: true }).click();
  await menu.getByRole("tabpanel", { name: "Worker", exact: true })
    .getByRole("button", { name: "5.6 Luna Codex Primary", exact: true, pressed: true }).waitFor();
  await closePopover(page, menu);
});
