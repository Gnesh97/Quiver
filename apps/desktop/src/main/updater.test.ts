import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { StopResult } from "./daemon-launcher.js";
import type { UpdateState } from "./update-state.js";
import {
  createElectronEngine, createFeedEngine, createUpdater, isNewer, isReleaseUrl, loopbackFeed, releaseUrl, waitForWritable,
  type UpdateEngine
} from "./updater.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  while (cleanups.length > 0) cleanups.pop()!();
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-update-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Stands in for the release files on GitHub. */
async function feedServer(reply: { status?: number; body: string; hang?: boolean }) {
  const requests: http.IncomingMessage[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req);
    if (reply.hang) return;
    res.writeHead(reply.status ?? 200).end(reply.body);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

const yml = (version: string) => `version: ${version}\nfiles:\n  - url: Quiver-Setup-${version}.exe\n    sha512: x\npath: Quiver-Setup-${version}.exe\n`;

function fakeEngine(patch: { manual?: boolean; check?: Mock<UpdateEngine["check"]>; download?: Mock<UpdateEngine["download"]> } = {}) {
  return {
    manual: false,
    check: vi.fn<UpdateEngine["check"]>(async () => "0.6.0"),
    download: vi.fn<UpdateEngine["download"]>(async (onPercent) => onPercent(41.6)),
    prepare: vi.fn<UpdateEngine["prepare"]>(async () => {}),
    install: vi.fn<UpdateEngine["install"]>(),
    ...patch
  };
}

function make(patch: Partial<Parameters<typeof createUpdater>[0]> = {}) {
  const states: UpdateState[] = [];
  const opened: string[] = [];
  const stopService = vi.fn(async (): Promise<StopResult> => ({ stopped: true, status: null }));
  const waitForRelease = vi.fn(async () => {});
  const updater = createUpdater({
    engine: fakeEngine(), currentVersion: "0.5.1", prefsFile: path.join(tempDir(), "update-prefs.json"), isPackaged: true,
    stopService, waitForRelease, openExternal: async (url) => { opened.push(url); },
    publish: (state) => states.push(state), ...patch
  });
  cleanups.push(() => updater.stop());
  return { updater, states, opened, stopService, waitForRelease };
}

describe.each(["latest.yml", "latest-mac.yml"])("a feed with %s", (fileName) => {
  const feed = (url: string, timeoutMs?: number) => createFeedEngine(url, fileName, "0.5.1", timeoutMs);

  it("finds a newer version and leaves the download to the user", async () => {
    const server = await feedServer({ body: yml("0.6.0") });
    const { updater } = make({ engine: feed(server.url) });
    await updater.check();
    expect(updater.getState()).toMatchObject({ status: "manual-download", version: "0.6.0" });
    expect(server.requests.map((req) => req.url)).toEqual([`/${fileName}`]);
    // Nothing about the user or this computer is sent.
    expect(Object.keys(server.requests[0]!.headers).filter((name) => /cookie|authorization|staging/i.test(name))).toEqual([]);
  });

  it.each(["0.5.1", "0.5.0"])("is up to date with %s", async (version) => {
    const { updater } = make({ engine: feed((await feedServer({ body: yml(version) })).url) });
    await updater.check();
    expect(updater.getState()).toMatchObject({ status: "up-to-date", version: null });
  });

  it.each([
    { status: 500, body: yml("0.6.0") },
    { body: "<html>not found</html>" },
    { body: "version: ../../evil\n" },
    { body: "version: javascript:alert(1)\n" },
    { body: yml("0.6.0") + "#".repeat(64 * 1024) }
  ])("reports a bad answer as an error", async (reply) => {
    const { updater } = make({ engine: feed((await feedServer(reply)).url) });
    await updater.check();
    expect(updater.getState()).toMatchObject({ status: "error", problem: "check", version: null });
  });

  it("gives up on a server that does not answer", async () => {
    const { updater } = make({ engine: feed((await feedServer({ body: "", hang: true })).url, 100) });
    await updater.check();
    expect(updater.getState()).toMatchObject({ status: "error", problem: "check" });
  });

  it("reports a server that is not there as an error", async () => {
    const { updater } = make({ engine: feed("http://127.0.0.1:1") });
    await updater.check();
    expect(updater.getState()).toMatchObject({ status: "error", problem: "check" });
  });
});

describe("preferences", () => {
  it("keeps the put-off version and the switch across restarts", async () => {
    const prefsFile = path.join(tempDir(), "update-prefs.json");
    const first = make({ prefsFile });
    expect(first.updater.getState().autoCheck).toBe(true);
    await first.updater.check();
    first.updater.dismiss();
    first.updater.setAutoCheck(false);
    expect(JSON.parse(fs.readFileSync(prefsFile, "utf8"))).toEqual({ autoCheck: false, dismissedVersion: "0.6.0" });

    const second = make({ prefsFile });
    expect(second.updater.getState().autoCheck).toBe(false);
    await second.updater.check();
    expect(second.updater.getState()).toMatchObject({ version: "0.6.0", dismissed: true });
  });

  it("shows a later version again, and the put-off one when the user asks", async () => {
    const engine = fakeEngine({ manual: true });
    const { updater } = make({ engine });
    await updater.check();
    updater.dismiss();
    expect(updater.getState().dismissed).toBe(true);
    engine.check.mockResolvedValue("0.6.1");
    await updater.check();
    expect(updater.getState()).toMatchObject({ version: "0.6.1", dismissed: false });
    updater.dismiss();
    await updater.check(true);
    expect(updater.getState().dismissed).toBe(false);
  });

  it("starts over from a damaged file", () => {
    const prefsFile = path.join(tempDir(), "update-prefs.json");
    fs.writeFileSync(prefsFile, "{not json");
    expect(make({ prefsFile }).updater.getState()).toMatchObject({ autoCheck: true, dismissed: false });
  });
});

describe("downloading", () => {
  it("fetches a newer version by itself and never installs it by itself", async () => {
    const engine = fakeEngine();
    const { updater, states, stopService } = make({ engine });
    await updater.check();
    expect(states.map((state) => [state.status, state.percent])).toEqual(
      [["checking", null], ["available", null], ["downloading", 0], ["downloading", 42], ["downloaded", null]]);
    expect(engine.install).not.toHaveBeenCalled();
    expect(stopService).not.toHaveBeenCalled();
  });

  it("offers the download again when it fails", async () => {
    const engine = fakeEngine();
    engine.download.mockRejectedValueOnce(new Error("offline"));
    const { updater } = make({ engine });
    await updater.check();
    expect(updater.getState()).toMatchObject({ status: "available", problem: "download" });
    await updater.download();
    expect(updater.getState()).toMatchObject({ status: "downloaded", problem: null });
  });

  it("leaves a running and a finished download alone on the next check", async () => {
    let finish = () => {};
    const engine = fakeEngine({ download: vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })) });
    const { updater, states } = make({ engine });
    const first = updater.check();
    await vi.waitFor(() => expect(updater.getState().status).toBe("downloading"));
    await updater.check();
    finish();
    await first;
    const published = states.length;
    engine.check.mockRejectedValue(new Error("offline"));
    await updater.check();
    expect(updater.getState()).toMatchObject({ status: "downloaded", version: "0.6.0", problem: null });
    expect(states.length).toBe(published);
    expect(engine.check).toHaveBeenCalledTimes(1);
  });
});

describe("a check that answers late", () => {
  it.each([null, "0.6.0"])("does not overwrite a download started meanwhile (answer: %s)", async (answer) => {
    let reply: (version: string | null) => void = () => {};
    let finish = () => {};
    const engine = fakeEngine();
    engine.download.mockRejectedValueOnce(new Error("offline"));
    const { updater } = make({ engine });
    await updater.check();
    engine.check.mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }));
    engine.download.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const late = updater.check();
    const download = updater.download();
    reply(answer);
    await late;
    expect(updater.getState()).toMatchObject({ status: "downloading", version: "0.6.0" });
    finish();
    await download;
    expect(engine.download).toHaveBeenCalledTimes(2);
  });
});

describe("restart to update", () => {
  async function downloaded(patch: Parameters<typeof make>[0] = {}) {
    const engine = fakeEngine();
    const made = make({ engine, ...patch });
    await made.updater.check();
    return { engine, ...made };
  }

  it("never installs while the service is busy, and installs on a later try once it is idle", async () => {
    const { updater, engine, stopService, waitForRelease } = await downloaded();
    stopService.mockResolvedValueOnce({ stopped: false, status: 409 });
    await updater.install();
    expect(updater.getState()).toMatchObject({ status: "busy-deferred", version: "0.6.0" });
    expect(engine.install).not.toHaveBeenCalled();
    expect(waitForRelease).not.toHaveBeenCalled();
    await updater.check();
    expect(updater.getState().status).toBe("busy-deferred");

    await updater.install();
    expect(engine.install).toHaveBeenCalledTimes(1);
    expect(waitForRelease.mock.invocationCallOrder[0]!).toBeLessThan(engine.install.mock.invocationCallOrder[0]!);
  });

  it("installs once when asked twice", async () => {
    const { updater, engine, stopService } = await downloaded();
    await Promise.all([updater.install(), updater.install()]);
    await updater.install();
    expect(stopService).toHaveBeenCalledTimes(1);
    expect(engine.install).toHaveBeenCalledTimes(1);
  });

  it.each([
    async (): Promise<StopResult> => ({ stopped: false, status: null }),
    async (): Promise<StopResult> => { throw new Error("does not stop"); }
  ])("does not install when the service did not stop", async (stop) => {
    const { updater, engine } = await downloaded({ stopService: stop });
    await updater.install();
    expect(updater.getState()).toMatchObject({ status: "downloaded", problem: "stop" });
    expect(engine.install).not.toHaveBeenCalled();
  });

  it("does not start the installer while the service's program is still locked", async () => {
    const { updater, engine } = await downloaded({ waitForRelease: async () => { throw new Error("locked"); } });
    await updater.install();
    expect(updater.getState()).toMatchObject({ status: "error", problem: "install" });
    expect(engine.install).not.toHaveBeenCalled();
  });

  it("says so when the installer does not start", async () => {
    const { updater, engine } = await downloaded();
    engine.install.mockImplementation((onError) => onError(new Error("spawn failed")));
    await updater.install();
    expect(updater.getState()).toMatchObject({ status: "error", problem: "install" });
    await updater.check();
    expect(updater.getState()).toMatchObject({ status: "error", problem: "install" });
  });

  it("leaves the service running when the install cannot work, and offers the release page", async () => {
    const { updater, engine, stopService, opened } = await downloaded();
    engine.prepare.mockRejectedValueOnce(new Error("folder not writable"));
    await updater.install();
    expect(updater.getState()).toMatchObject({ status: "downloaded", problem: "blocked" });
    expect(stopService).not.toHaveBeenCalled();
    expect(engine.install).not.toHaveBeenCalled();
    await updater.openRelease();
    expect(opened).toEqual(["https://github.com/Gnesh97/Quiver/releases/tag/v0.6.0"]);
    await updater.install();
    expect(engine.install).toHaveBeenCalledTimes(1);
  });

  it("does nothing before a download", async () => {
    const { updater, stopService } = make();
    await updater.install();
    expect(stopService).not.toHaveBeenCalled();
  });

  it("waits for a file that can be written", async () => {
    const file = path.join(tempDir(), "node.exe");
    fs.writeFileSync(file, "");
    await expect(waitForWritable(file, 100)).resolves.toBeUndefined();
    await expect(waitForWritable(path.join(file, "locked"), 100)).rejects.toThrow("still in use");
  });
});

describe("the release page", () => {
  it("is all a manual update opens", async () => {
    const engine = createFeedEngine((await feedServer({ body: yml("0.6.0") })).url, "latest-mac.yml", "0.5.1");
    const { updater, opened, stopService } = make({ engine });
    await updater.check();
    await updater.download();
    await updater.install();
    await updater.openRelease();
    expect(opened).toEqual(["https://github.com/Gnesh97/Quiver/releases/tag/v0.6.0"]);
    expect(updater.getState().status).toBe("manual-download");
    expect(stopService).not.toHaveBeenCalled();
  });

  it("shows the notes of this version while there is no newer one", async () => {
    const { updater, opened } = make();
    await updater.openRelease();
    expect(opened).toEqual(["https://github.com/Gnesh97/Quiver/releases/tag/v0.5.1"]);
  });

  it.each([
    "https://evil.example/Gnesh97/Quiver/releases/tag/v1.0.0", "https://github.com/evil/Quiver/releases/tag/v1.0.0",
    "https://github.com.evil.example/Gnesh97/Quiver/releases", "http://github.com/Gnesh97/Quiver/releases",
    "https://github.com/Gnesh97/Quiver/releases/tag/v1.0.0/../../../../evil", "javascript:alert(1)", "file:///etc/passwd"
  ])("rejects %s", (url) => {
    expect(isReleaseUrl(url)).toBe(false);
  });

  it("builds no address from something that is not a version", () => {
    expect(() => releaseUrl("1.0.0/../x")).toThrow();
    expect(isReleaseUrl(releaseUrl("1.2.3-beta.1"))).toBe(true);
  });

  it("compares versions", () => {
    expect([isNewer("0.10.0", "0.9.9"), isNewer("1.0.0", "1.0.0-rc.1"), isNewer("1.0.0-rc.10", "1.0.0-rc.9")]).toEqual([true, true, true]);
    expect([isNewer("0.5.1", "0.5.1"), isNewer("1.0.0-rc.1", "1.0.0")]).toEqual([false, false]);
  });

  it("takes a test feed from this computer only", () => {
    expect(loopbackFeed("http://127.0.0.1:4321/")).toBe("http://127.0.0.1:4321");
    for (const value of [undefined, "", "https://example.com", "http://localhost:1", "http://127.0.0.1.evil.example:80", "http://127.0.0.1:80@evil.example", "file:///tmp"]) {
      expect(loopbackFeed(value)).toBeNull();
    }
  });
});

describe("automatic checks", () => {
  const sixHours = 6 * 60 * 60 * 1000;

  it("checks after ten seconds and then every six hours, while switched on", async () => {
    vi.useFakeTimers();
    const engine = fakeEngine({ check: vi.fn(async () => null) });
    const { updater } = make({ engine });
    updater.start();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(engine.check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(engine.check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(engine.check).toHaveBeenCalledTimes(2);
    updater.setAutoCheck(false);
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(engine.check).toHaveBeenCalledTimes(2);
    updater.setAutoCheck(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(engine.check).toHaveBeenCalledTimes(3);
  });

  it("asks nothing when the app is not packaged", async () => {
    vi.useFakeTimers();
    const engine = fakeEngine();
    const { updater } = make({ engine, isPackaged: false });
    updater.start();
    updater.setAutoCheck(true);
    await vi.advanceTimersByTimeAsync(sixHours * 2);
    expect(engine.check).not.toHaveBeenCalled();
  });
});

describe("electron-updater", () => {
  function fakeAutoUpdater() {
    const events = new EventEmitter();
    return Object.assign(events, {
      autoDownload: true, autoInstallOnAppQuit: true, forceDevUpdateConfig: false, requestHeaders: null as Record<string, number | string | string[] | undefined> | null,
      setFeedURL: vi.fn(),
      checkForUpdates: vi.fn(async () => ({ isUpdateAvailable: true, updateInfo: { version: "0.6.0" } })),
      downloadUpdate: async (): Promise<string[]> => { events.emit("download-progress", { percent: 50 }); return []; },
      quitAndInstall: vi.fn()
    });
  }

  it("downloads and installs only when told, and sends no user id", async () => {
    const autoUpdater = fakeAutoUpdater();
    const engine = createElectronEngine(autoUpdater, null);
    expect(autoUpdater).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: false, forceDevUpdateConfig: false, requestHeaders: { "x-user-staging-id": "none" } });
    expect(autoUpdater.setFeedURL).not.toHaveBeenCalled();
    expect(await engine.check()).toBe("0.6.0");
    const percents: number[] = [];
    await engine.download((percent) => percents.push(percent));
    expect(percents).toEqual([50]);
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  it("can install only while the download is there and the AppImage can be replaced", async () => {
    const file = path.join(tempDir(), "update.bin");
    fs.writeFileSync(file, "new");
    const autoUpdater = fakeAutoUpdater();
    autoUpdater.downloadUpdate = async () => [file];
    const engine = createElectronEngine(autoUpdater, null, { appImage: path.join(tempDir(), "Quiver.AppImage") });
    await engine.download(() => {});
    await expect(engine.prepare()).resolves.toBeUndefined();

    const elsewhere = createElectronEngine(autoUpdater, null, { appImage: path.join(tempDir(), "gone", "Quiver.AppImage") });
    await elsewhere.download(() => {});
    await expect(elsewhere.prepare()).rejects.toThrow();

    fs.rmSync(file);
    await expect(engine.prepare()).rejects.toThrow();
  });

  it.each([
    ["/tmp/appimage_extracted_1a2b/resources", "1"],
    ["/tmp/.mount_Quiver/resources", undefined]
  ])("starts the new version the way this one runs (%s)", (resourcesPath, expected) => {
    const env: NodeJS.ProcessEnv = {};
    createElectronEngine(fakeAutoUpdater(), null, { resourcesPath, env }).install(() => {});
    expect(env.APPIMAGE_EXTRACT_AND_RUN).toBe(expected);
  });

  it("uses a test feed when one is given", () => {
    const autoUpdater = fakeAutoUpdater();
    createElectronEngine(autoUpdater, "http://127.0.0.1:5");
    expect(autoUpdater.setFeedURL).toHaveBeenCalledWith({ provider: "generic", url: "http://127.0.0.1:5" });
    expect(autoUpdater.forceDevUpdateConfig).toBe(true);
  });
});
