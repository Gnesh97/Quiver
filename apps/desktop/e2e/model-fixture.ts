import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron, type ElectronApplication, type Page } from "playwright-core";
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
      await page.getByRole("dialog").getByText("Found", { exact: true }).first().waitFor();
      await page.getByRole("button", { name: "Choose folder..." }).click();
      await page.getByText("Choose another folder...").waitFor();
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await use(device);
    } finally {
      fs.writeFileSync(path.join(dir, "release"), "");
      await stop();
      await vi.waitFor(() => fs.rmSync(dir, { recursive: true, force: true }), { timeout: 20000, interval: 250 });
    }
  }
});

export const trigger = (page: Page, label: string) => page.getByRole("button", { name: new RegExp("^" + label) });
export const field = (page: Page, name: string) => page.getByRole("combobox", { name, exact: true });
export async function choose(page: Page, label: string, model = "gpt-6.2-sol", backup = false) {
  await trigger(page, label).click();
  if (label === "Chat model") {
    const menu = page.getByRole("dialog", { name: label });
    await menu.getByRole("button", { name: model }).click();
    await menu.waitFor({ state: "hidden" });
    await vi.waitFor(async () => expect(await trigger(page, label).getAttribute("aria-label")).toContain(model));
    await trigger(page, label).click();
    await menu.getByRole("button", { name: "High", exact: true }).click();
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    return;
  }
  const account = model.startsWith("claude") ? "claude-primary" : "codex-primary";
  if (await field(page, "Selection").count()) await field(page, "Selection").selectOption("pinned");
  await field(page, "Account").selectOption(account);
  await field(page, "Model").selectOption(model);
  await field(page, "Effort").selectOption("high");
  if (backup) {
    await page.getByText("Use a backup if the limit is reached", { exact: true }).click();
    await field(page, "Backup Account").selectOption("claude-primary");
    await field(page, "Backup Model").selectOption("claude-haiku-5-5");
    await field(page, "Backup Effort").selectOption("low");
  }
  await page.getByRole("button", { name: "Apply", exact: true }).click();
}
