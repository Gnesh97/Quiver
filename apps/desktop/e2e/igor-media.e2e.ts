import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { _electron, type ElectronApplication, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { buildDynamicCsp } from "../src/main/csp";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("../", import.meta.url));
const desktopRequire = createRequire(path.join(desktop, "package.json"));
const fixture = path.join(desktop, "e2e/fixtures/igor");
const temp = mkdtempSync(path.join(tmpdir(), "quiver-igor-"));
const archive = path.join(temp, "app.asar");
const avatar = "[data-igor-state]";
const activeVideo = `${avatar} video[data-igor-active="true"]`;
let app: ElectronApplication;
let page: Page;
const consoleErrors: string[] = [];
const mediaRequests: string[] = [];

beforeAll(async () => {
  const { build } = await import(pathToFileURL(desktopRequire.resolve("vite")).href);
  const contents = path.join(temp, "app");
  await build({
    configFile: false,
    root: fixture,
    base: "./",
    logLevel: "error",
    esbuild: { jsx: "automatic" },
    build: { outDir: contents, assetsInlineLimit: 0 }
  });
  writeFileSync(path.join(contents, "package.json"), JSON.stringify({ name: "igor-media-test", main: "main.cjs" }));
  writeFileSync(path.join(contents, "main.cjs"), `
    const { app, BrowserWindow, session } = require("electron");
    app.whenReady().then(() => {
      session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        callback({ responseHeaders: {
          ...details.responseHeaders, "Content-Security-Policy": [${JSON.stringify(buildDynamicCsp(45123))}]
        } });
      });
      const window = new BrowserWindow({
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false }
      });
      return window.loadFile("index.html");
    });
  `);
  const builder = require.resolve("app-builder-lib", { paths: [require.resolve("electron-builder")] });
  const { createPackage } = require(require.resolve("@electron/asar", { paths: [builder] }));
  await createPackage(contents, archive);

  const linux = process.platform === "linux";
  const headless = linux && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  const cache = path.join(temp, "cache");
  mkdirSync(cache);
  app = await _electron.launch({
    executablePath: desktopRequire("electron"),
    chromiumSandbox: true,
    args: [
      ...(headless ? ["--ozone-platform=headless", "--disable-gpu"] : []),
      `--user-data-dir=${path.join(temp, "profile")}`,
      archive
    ],
    env: { ...process.env, XDG_CACHE_HOME: cache }
  });
  page = await app.firstWindow();
  expect(await app.evaluate(({ app }) => app.commandLine.hasSwitch("no-sandbox"))).toBe(false);
  page.on("pageerror", (error) => consoleErrors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("request", (request) => {
    if (request.url().includes(".webm")) mediaRequests.push(request.url());
  });
});

afterAll(async () => {
  await app?.close();
  rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

afterEach(() => {
  expect(consoleErrors).toEqual([]);
});

beforeEach(async () => {
  consoleErrors.length = 0;
  const response = await page.reload();
  expect(await response?.headerValue("content-security-policy")).toBe(buildDynamicCsp(45123));
  await waitForPlaying();
});

async function waitForPlaying(hash = "") {
  await page.waitForFunction(({ selector, hash }) => {
    const video = document.querySelector<HTMLVideoElement>(selector);
    return video && new URL(video.currentSrc).hash === hash && video.currentTime > 0 && !video.paused;
  }, { selector: activeVideo, hash }, { timeout: 5_000 });
}

async function changeState(state: string, reduceMotion = false) {
  await page.evaluate((detail) => window.dispatchEvent(new CustomEvent("igor-state", { detail })), { state, reduceMotion });
}

async function waitForPoster() {
  await page.waitForFunction((selector) => {
    const img = document.querySelector<HTMLImageElement>(`${selector} img`);
    return img?.complete && img.naturalWidth > 0 && getComputedStyle(img).opacity === "1"
      && !document.querySelector(`${selector} video[data-igor-active="true"]`);
  }, avatar, { timeout: 5_000 });
}

it("decodes transparent local VP9 video from the archive under the app policy", async () => {
  const result = await page.locator(activeVideo).evaluate((video: HTMLVideoElement) => {
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d")!;
    context.drawImage(video, 0, 0);
    return {
      src: video.currentSrc,
      loop: video.loop,
      alpha: [context.getImageData(0, 0, 1, 1).data[3], context.getImageData(16, 16, 1, 1).data[3]]
    };
  });
  expect(result.src).toMatch(/^file:\/\/.*\/app\.asar\/assets\/loop-.*\.webm$/);
  expect(result.alpha).toEqual([0, 255]);
  expect(result.loop).toBe(true);
});

it("uses the poster for missing and corrupt clips, and can resume with a valid clip", async () => {
  const priorRequests = mediaRequests.length;
  await changeState("waiting_approval");
  await waitForPoster();
  expect(mediaRequests.slice(priorRequests)).toEqual([]);

  await page.evaluate(() => document.addEventListener("error", (event) => {
    if (event.target instanceof HTMLVideoElement) document.body.dataset.mediaError = event.target.src;
  }, true));
  await changeState("reviewing");
  await page.waitForFunction(() => document.body.dataset.mediaError?.includes("/corrupt-"), null, { timeout: 5_000 });
  await waitForPoster();
  await changeState("idle");
  await waitForPlaying();
});

it("keeps the active slot while loading and settles on the latest rapid state", async () => {
  const immediatelyActive = await page.evaluate((selector) => {
    window.dispatchEvent(new CustomEvent("igor-state", { detail: { state: "greeting_wave" } }));
    window.dispatchEvent(new CustomEvent("igor-state", { detail: { state: "working_typing" } }));
    return document.querySelector<HTMLVideoElement>(selector)?.currentSrc;
  }, activeVideo);
  expect(immediatelyActive).toMatch(/\/loop-.*\.webm$/);
  await waitForPlaying("#working");
  await page.waitForFunction((selector) => {
    const videos = Array.from(document.querySelectorAll<HTMLVideoElement>(`${selector} video`));
    return videos.length === 2 && videos.filter((video) => !video.paused).length === 1;
  }, avatar, { timeout: 5_000 });
  expect(await page.locator(avatar).getAttribute("data-igor-state")).toBe("working_typing");
  expect(await page.locator("#fixture").getAttribute("data-ended")).toBe("0");
});

it("finishes a real one-shot and falls back without video when motion is reduced", async () => {
  await page.evaluate(() => document.addEventListener("ended", (event) => {
    if (event.target instanceof HTMLVideoElement && !event.target.loop) {
      document.body.dataset.endedMedia = event.target.currentSrc;
    }
  }, true));
  await changeState("greeting_wave");
  await page.locator('#fixture[data-ended="1"] [data-igor-state="idle"]').waitFor({ timeout: 5_000 });
  expect(await page.locator("body").getAttribute("data-ended-media")).toContain("/one-shot-");
  await waitForPlaying();

  const priorRequests = mediaRequests.length;
  await changeState("greeting_wave", true);
  await waitForPoster();
  expect(await page.locator(`${avatar} video`).count()).toBe(0);
  expect(mediaRequests.slice(priorRequests)).toEqual([]);
  await page.locator('#fixture[data-ended="2"] [data-igor-state="idle"]').waitFor({ timeout: 5_000 });
});

it("pauses and resumes playback when document visibility changes", async () => {
  const paused = await page.evaluate((selector) => {
    // Test the media behavior without relying on window-manager visibility in headless runs.
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    const paused = document.querySelector<HTMLVideoElement>(selector)?.paused;
    Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
    return paused;
  }, activeVideo);
  expect(paused).toBe(true);
  await waitForPlaying();
});
