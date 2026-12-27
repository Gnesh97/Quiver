// The app's own update: what is known, what is fetched, and when it may be installed. No Electron here, so that it can be
// tested; index.ts hands it what it needs. Only release metadata is read, and nothing about the user is sent.
import fs from "node:fs";
import path from "node:path";
import type { StopResult } from "./daemon-launcher.js";
import type { UpdateState } from "./update-state.js";

const RELEASES_URL = "https://github.com/Gnesh97/Quiver/releases";
/** The files of the latest published release. A draft is not served here. */
export const FEED_URL = `${RELEASES_URL}/latest/download`;

const FIRST_CHECK_MS = 10_000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const FEED_TIMEOUT_MS = 10_000;
const MAX_FEED_BYTES = 64 * 1024;

const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const RELEASE_URL = /^https:\/\/github\.com\/Gnesh97\/Quiver\/releases(\/tag\/v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)?$/;

/** The only addresses the app opens for an update. */
export function isReleaseUrl(url: string): boolean {
  return RELEASE_URL.test(url);
}

export function releaseUrl(version: string): string {
  if (!VERSION.test(version)) throw new Error("Not a version");
  return `${RELEASES_URL}/tag/v${version}`;
}

export function isNewer(candidate: string, current: string): boolean {
  const split = (version: string) => {
    const [numbers, ...pre] = version.split("-");
    return { numbers: numbers!.split(".").map(Number), pre: pre.join("-") };
  };
  const a = split(candidate);
  const b = split(current);
  for (let i = 0; i < 3; i++) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i]! > b.numbers[i]!;
  if (!a.pre || !b.pre) return !a.pre && Boolean(b.pre);
  return a.pre.localeCompare(b.pre, "en", { numeric: true }) > 0;
}

/** ACP_UPDATE_FEED_URL, for tests: a server on this computer and nowhere else. */
export function loopbackFeed(value: string | undefined): string | null {
  return value && /^http:\/\/127\.0\.0\.1:\d{1,5}(\/[A-Za-z0-9_./-]*)?$/.test(value) ? value.replace(/\/+$/, "") : null;
}

export interface UpdateEngine {
  /** The app cannot install by itself: the user downloads the new version. */
  manual: boolean;
  /** The newer version, or null. */
  check(): Promise<string | null>;
  download(onPercent: (percent: number) => void): Promise<void>;
  /** Rejects when an install could not work. Asked before anything is stopped. */
  prepare(): Promise<void>;
  /** Quits the app and installs. A failure that shows later goes to `onError`. */
  install(onError: (err: unknown) => void): void;
}

async function readCapped(res: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_FEED_BYTES) throw new Error("The update file is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Reads the version a release names in its update file, for builds that cannot install an update themselves. */
export function createFeedEngine(feed: string, fileName: string, currentVersion: string, timeoutMs = FEED_TIMEOUT_MS): UpdateEngine {
  const cannot = () => new Error("This build does not install updates");
  return {
    manual: true,
    async check() {
      const res = await fetch(`${feed}/${fileName}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`${fileName}: ${res.status}`);
      const version = /^version:[ \t]*['"]?([^'"\s]+)['"]?[ \t]*\r?$/m.exec(await readCapped(res))?.[1];
      if (!version || !VERSION.test(version)) throw new Error(`${fileName} names no version`);
      return isNewer(version, currentVersion) ? version : null;
    },
    download: () => Promise.reject(cannot()),
    prepare: () => Promise.reject(cannot()),
    install: () => { throw cannot(); }
  };
}

/** The part of electron-updater's autoUpdater that is used. */
export interface AutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  forceDevUpdateConfig: boolean;
  requestHeaders: Record<string, number | string | string[] | undefined> | null;
  setFeedURL(options: { provider: "generic"; url: string }): void;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: { version: string } } | null>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(): void;
  on(event: string, listener: (arg: any) => void): unknown;
  removeListener(event: string, listener: (arg: any) => void): unknown;
}

export function createElectronEngine(autoUpdater: AutoUpdaterLike, testFeed: string | null,
  running: { appImage?: string; resourcesPath?: string; env?: NodeJS.ProcessEnv } = {}): UpdateEngine {
  let downloaded: string | undefined;
  // Downloads are started here, and only "Restart to update" installs: quitting must not, while the service may be busy.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  // Otherwise every request carries an id that is made up once per installation.
  autoUpdater.requestHeaders = { "x-user-staging-id": "none" };
  if (testFeed) {
    autoUpdater.setFeedURL({ provider: "generic", url: testFeed });
    autoUpdater.forceDevUpdateConfig = true;
  }
  return {
    manual: false,
    async check() {
      const result = await autoUpdater.checkForUpdates();
      if (!result) throw new Error("Updates are not available in this build");
      return result.isUpdateAvailable ? result.updateInfo.version : null;
    },
    async download(onPercent) {
      const onProgress = (progress: { percent: number }) => onPercent(progress.percent);
      autoUpdater.on("download-progress", onProgress);
      try {
        [downloaded] = (await autoUpdater.downloadUpdate()) as string[];
      } finally {
        autoUpdater.removeListener("download-progress", onProgress);
      }
    },
    // Failures that would otherwise show only after the app, or its service, is gone.
    async prepare() {
      if (!downloaded) return;
      // A virus scanner may have taken the installer away.
      fs.accessSync(downloaded, fs.constants.R_OK);
      if (!running.appImage) return;
      // The old AppImage is deleted before the new one is moved there.
      const dir = path.dirname(running.appImage);
      fs.accessSync(dir, fs.constants.W_OK);
      const { bavail, bsize } = fs.statfsSync(dir);
      if (bavail * bsize < fs.statSync(downloaded).size) throw new Error(`${dir} has no room for the update`);
    },
    install(onError) {
      // Without FUSE the new AppImage only starts the way this one did, and it is started without its arguments.
      if (running.env && running.resourcesPath?.includes("appimage_extracted_")) running.env.APPIMAGE_EXTRACT_AND_RUN = "1";
      autoUpdater.on("error", onError);
      autoUpdater.quitAndInstall();
    }
  };
}

/** Windows keeps a program locked for a moment after its process has ended, and the installer gives up on a locked one. */
export async function waitForWritable(file: string, timeoutMs: number): Promise<void> {
  for (const deadline = Date.now() + timeoutMs; ; await new Promise((resolve) => setTimeout(resolve, 100))) {
    try {
      // Opened for writing, nothing is written.
      fs.closeSync(fs.openSync(file, "r+"));
      return;
    } catch {
      if (Date.now() > deadline) throw new Error(`${file} is still in use`);
    }
  }
}

interface Prefs {
  autoCheck: boolean;
  dismissedVersion: string | null;
}

function loadPrefs(file: string): Prefs {
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Prefs> | null;
    return { autoCheck: saved?.autoCheck !== false, dismissedVersion: typeof saved?.dismissedVersion === "string" ? saved.dismissedVersion : null };
  } catch {
    return { autoCheck: true, dismissedVersion: null };
  }
}

export function createUpdater(deps: {
  engine: UpdateEngine;
  currentVersion: string;
  prefsFile: string;
  isPackaged: boolean;
  stopService: () => Promise<StopResult>;
  waitForRelease: () => Promise<void>;
  openExternal: (url: string) => Promise<void>;
  publish: (state: UpdateState) => void;
}) {
  const { engine } = deps;
  const prefs = loadPrefs(deps.prefsFile);
  let view: Pick<UpdateState, "status" | "version" | "percent" | "problem"> = { status: "idle", version: null, percent: null, problem: null };
  let isChecking = false;
  let isInstalling = false;
  let first: NodeJS.Timeout | undefined;
  let repeat: NodeJS.Timeout | undefined;

  const getState = (): UpdateState => ({
    ...view,
    currentVersion: deps.currentVersion,
    autoCheck: prefs.autoCheck,
    dismissed: view.version !== null && view.version === prefs.dismissedVersion
  });
  const set = (patch: Partial<typeof view>) => {
    view = { ...view, ...patch };
    deps.publish(getState());
  };
  const savePrefs = () => {
    try {
      fs.writeFileSync(deps.prefsFile, JSON.stringify(prefs));
    } catch (err: unknown) {
      console.warn("[acp-desktop] the update preferences could not be saved:", (err as Error).message);
    }
    deps.publish(getState());
  };

  async function download(): Promise<void> {
    if (engine.manual || isInstalling || view.status !== "available") return;
    set({ status: "downloading", percent: 0, problem: null });
    try {
      await engine.download((percent) => {
        const rounded = Math.round(percent);
        if (view.status === "downloading" && rounded !== view.percent) set({ percent: rounded });
      });
      set({ status: "downloaded", percent: null });
    } catch (err: unknown) {
      console.warn("[acp-desktop] the update could not be downloaded:", (err as Error).message);
      set({ status: "available", percent: null, problem: "download" });
    }
  }

  async function check(manual = false): Promise<void> {
    // Asking by hand brings a put-off version back.
    if (manual && prefs.dismissedVersion !== null) {
      prefs.dismissedVersion = null;
      savePrefs();
    }
    // What is fetched or waits for its restart stays; a later version is found after the restart.
    if (isChecking || isInstalling || ["downloading", "downloaded", "busy-deferred"].includes(view.status)) return;
    const isQuiet = ["idle", "up-to-date", "error"].includes(view.status);
    isChecking = true;
    let version: string | null;
    try {
      if (isQuiet) set({ status: "checking", problem: null });
      version = await engine.check();
      if (version !== null && !VERSION.test(version)) throw new Error("The release names no version");
    } catch (err: unknown) {
      console.warn("[acp-desktop] the check for updates failed:", (err as Error).message);
      // A banner that is up stays up.
      if (isQuiet) set({ status: "error", problem: "check" });
      else if (manual) set({ problem: "check" });
      return;
    } finally {
      isChecking = false;
    }
    // A download or an install may have started while the answer was on its way.
    if (isInstalling || ["downloading", "downloaded", "busy-deferred"].includes(view.status)) return;
    if (version === null) return set({ status: "up-to-date", version: null, problem: null });
    set({ status: engine.manual ? "manual-download" : "available", version, problem: null });
    await download();
  }

  async function install(): Promise<void> {
    if (isInstalling || (view.status !== "downloaded" && view.status !== "busy-deferred")) return;
    isInstalling = true;
    try {
      await engine.prepare();
    } catch (err: unknown) {
      console.warn("[acp-desktop] the update cannot be installed:", (err as Error).message);
      isInstalling = false;
      return set({ status: "downloaded", problem: "blocked" });
    }
    let isStopped = false;
    const failed = (err: unknown) => {
      console.warn("[acp-desktop] the update could not be installed:", (err as Error).message);
      // With the service gone there is no carrying on: the user is told to open the app again.
      set(isStopped ? { status: "error", problem: "install" } : { status: "downloaded", problem: "stop" });
    };
    try {
      // The service ends only when nothing runs; while it is busy nothing is installed.
      const { stopped, status } = await deps.stopService();
      if (!stopped) {
        isInstalling = false;
        return set(status === 409 ? { status: "busy-deferred", problem: null } : { status: "downloaded", problem: "stop" });
      }
      isStopped = true;
      await deps.waitForRelease();
      engine.install(failed);
    } catch (err: unknown) {
      failed(err);
      if (!isStopped) isInstalling = false;
    }
  }

  function stop(): void {
    clearTimeout(first);
    clearInterval(repeat);
  }

  function start(): void {
    stop();
    if (!deps.isPackaged || !prefs.autoCheck) return;
    first = setTimeout(() => {
      void check();
      repeat = setInterval(() => void check(), CHECK_EVERY_MS);
    }, FIRST_CHECK_MS);
  }

  return {
    getState, start, stop, check, download, install,
    dismiss(): void {
      if (view.version === null) return;
      prefs.dismissedVersion = view.version;
      savePrefs();
    },
    async openRelease(): Promise<void> {
      const url = releaseUrl(view.version ?? deps.currentVersion);
      if (!isReleaseUrl(url)) throw new Error("Not a release page of this app");
      await deps.openExternal(url);
    },
    setAutoCheck(on: boolean): void {
      prefs.autoCheck = on;
      savePrefs();
      start();
    }
  };
}

export type Updater = ReturnType<typeof createUpdater>;
