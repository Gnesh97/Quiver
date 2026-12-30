import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron, type ElectronApplication, type Locator, type Page } from "playwright-core";
import { expect, test, vi } from "vitest";
import { buildModelCatalog } from "../../../packages/core/src/model-selection";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.dirname(here);
const electron = createRequire(path.join(desktop, "package.json"))("electron") as string;

export function fixtureModels() {
  const cliVersion = execFileSync(process.execPath, [path.join(here, "fake-model.mjs"), "--version"], {
    encoding: "utf8"
  }).trim();
  return buildModelCatalog([
    { id: "codex-primary", adapter: "codex-cli", enabled: true, cliVersion },
    { id: "claude-primary", adapter: "claude-code", enabled: true, cliVersion }
  ]).flatMap(account => account.models);
}

type Scenario = { limit?: boolean; used?: number; hold?: boolean; reset?: number };
type Device = {
  page: Page;
  app: ElectronApplication;
  dir: string;
  restart(): Promise<void>;
  calls(): string[][];
  script(...steps: Scenario[]): void;
};

export const it = test.extend<{ device: Device }>({
  device: async ({}, use) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "Quiver seçim "));
    const [data, config, repo, home, codex] = ["data", "config", "repo", "home", "codex"].map(name => path.join(dir, name)) as [string,string,string,string,string];
    for (const folder of [data, config, repo, home, codex]) fs.mkdirSync(folder);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "README.md"), "# Demo\n");
    git("add", ".");
    git("-c", "user.name=e2e", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "init");
    const binary = path.join(dir, "fake-model.mjs");
    fs.copyFileSync(path.join(here, "fake-model.mjs"), binary);
    const cmd = path.join(dir, "model.cmd");
    fs.writeFileSync(cmd, '@node "%~dp0\\fake-model.mjs" %*\r\n');
    const cli = JSON.stringify(process.platform === "win32" ? cmd : binary);
    const source = path.resolve(desktop, "../../config");
    for (const name of ["routing.yaml", "skills.yaml"]) fs.copyFileSync(path.join(source, name), path.join(config, name));
    const providers = fs.readFileSync(path.join(source, "providers.yaml"), "utf8")
      .replace("binary: codex", `binary: ${cli}\n    codexHome: ${JSON.stringify(codex)}`)
      .replace("binary: claude", `binary: ${cli}`)
      .replace(/(id: antigravity-primary[\s\S]*?enabled:) true/, "$1 false");
    fs.writeFileSync(path.join(config, "providers.yaml"), providers);
    const env = { ...process.env };
    for (const name of Object.keys(env)) if (/^(CLAUDE_CONFIG_DIR|CODEX_HOME)$/i.test(name)) delete env[name];
    const log = path.join(dir, "calls.jsonl");
    const device = {
      dir,
      calls: () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [],
      script: (...steps: Scenario[]) => fs.writeFileSync(path.join(dir, "steps.json"), JSON.stringify(steps)),
      restart: async () => { await stop(); await start(); }
    } as Device;
    async function start() {
      device.app = await _electron.launch({
        executablePath: electron,
        args: [...(process.platform === "linux" ? ["--no-sandbox"] : []), `--user-data-dir=${dir}/profile`, desktop],
        env: { ...env, HOME: home, USERPROFILE: home, ACP_CONFIG_DIR: config, ACP_DATA_DIR: data, GIT_CONFIG_COUNT: "0" } as Record<string,string>
      });
      await device.app.evaluate(({ dialog }, folder) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
      }, repo);
      device.page = await device.app.firstWindow();
      device.page.setDefaultTimeout(25000);
      await device.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1280, 840));
    }
    async function stop() {
      const electronProcess = device.app?.process();
      await device.app?.evaluate(({ app }) => app.exit()).catch(() => {});
      // Reopening the same profile before the previous instance exits can lose the new window.
      if (electronProcess) await vi.waitFor(() => {
        expect(electronProcess.exitCode !== null || electronProcess.signalCode !== null).toBe(true);
      }, { timeout: 10000 });
      const runtime = path.join(data, "runtime.json");
      if (!fs.existsSync(runtime)) return;
      const { pid } = JSON.parse(fs.readFileSync(runtime, "utf8"));
      try { process.kill(pid); } catch { return; }
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10000 });
    }
    try {
      await start();
      const page = device.page;
      const setup = page.getByRole("dialog", { name: "Set up Quiver", exact: true, includeHidden: true });
      await setup.getByText("Found", { exact: true }).first().waitFor();
      await setup.getByRole("button", { name: "Choose folder...", exact: true }).click();
      await setup.getByText("Choose another folder...", { exact: true }).waitFor();
      await setup.getByRole("button", { name: "Close", exact: true }).click();
      await setup.waitFor({ state: "hidden" });
      await use(device);
    } finally {
      fs.writeFileSync(path.join(dir, "release"), "");
      await stop();
      await vi.waitFor(() => fs.rmSync(dir, { recursive: true, force: true }), { timeout: 20000, interval: 250 });
    }
  }
});

export const trigger = (page: Page, label: string) => page.getByRole("button", { name: new RegExp("^" + label) });
export const field = (editor: Locator, name: string) => editor.getByRole("combobox", { name, exact: true });

export async function popoverFor(button: Locator) {
  const opener = await button.elementHandle();
  await button.click();
  // A modal popover hides its trigger from the accessibility tree and can lose its name during exit.
  const id = await opener.getAttribute("aria-controls");
  await opener.dispose();
  expect(id).toBeTruthy();
  const popover = button.page().locator(`[id="${id}"]`);
  await popover.waitFor();
  return popover;
}

export async function closePopover(page: Page, popover: Locator) {
  await page.keyboard.press("Escape");
  await popover.waitFor({ state: "detached" });
}

export async function openChatWork(page: Page) {
  const menu = await popoverFor(trigger(page, "Models ·"));
  await menu.getByRole("tab", { name: "Worker", exact: true }).click();
  await menu.getByRole("tabpanel", { name: "Worker", exact: true })
    .getByRole("button", { name: "Start from chat", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Start from chat", exact: true, includeHidden: true });
  await dialog.waitFor();
  return dialog;
}

export async function chooseComposerModel(page: Page, target: "Orchestrator" | "Worker" | "Task model" | "Note model", model: string, effort = "High") {
  const tab = target === "Orchestrator" || target === "Worker";
  const button = trigger(page, `${tab ? "Models" : target} ·`);
  const open = async () => {
    const menu = await popoverFor(button);
    if (tab) await menu.getByRole("tab", { name: target, exact: true }).click();
    else expect(await menu.getByRole("tab").count()).toBe(0);
    return { menu, panel: tab ? menu.getByRole("tabpanel", { name: target, exact: true }) : menu };
  };
  const name = `${model} ${model.startsWith("claude") ? "Claude" : "Codex"} Primary`;
  const first = await open();
  await first.panel.getByRole("button", { name, exact: true }).click();
  await first.menu.waitFor({ state: "detached" });
  const { menu, panel } = await open();
  await panel.getByRole("button", { name, exact: true, pressed: true }).waitFor();
  const reasoning = panel.getByRole("group", { name: "Reasoning", exact: true });
  await reasoning.getByRole("button", { name: effort, exact: true }).click();
  await reasoning.getByRole("button", { name: effort, exact: true, pressed: true }).waitFor();
  await closePopover(page, menu);
}

export async function chooseModelInForm(button: Locator, model: string, backup = false) {
  const editor = await popoverFor(button);
  const account = model.startsWith("claude") ? "claude-primary" : "codex-primary";
  const selection = field(editor, "Selection");
  if (await selection.count()) await selection.selectOption("pinned");
  await field(editor, "Account").selectOption(account);
  await field(editor, "Model").selectOption(model);
  await field(editor, "Effort").selectOption("high");
  if (backup) {
    await editor.getByRole("checkbox", { name: "Use a backup if the limit is reached", exact: true }).check();
    const backupAccount = field(editor, "Backup Account");
    await backupAccount.selectOption("claude-primary");
    await field(editor, "Backup Model").selectOption("claude-haiku-5-5");
    await field(editor, "Backup Effort").selectOption("low");
  }
  await editor.getByRole("button", { name: "Apply", exact: true }).click();
  await editor.waitFor({ state: "detached" });
}
